// Drop-in replacement for the old Next.js `/api/*` server routes.
// The original app ran these as server route handlers backed by Postgres.
// A static-exported Android WebView build has no server, so every one of
// those routes is reimplemented here as a plain client-side function that
// talks to IndexedDB (src/lib/local-db.ts) and, for LLM calls, fetches the
// gateway directly from the device.
//
// `localFetch(path, init)` mirrors the shape of the old `fetch("/api/...")`
// calls (same request bodies, same Response-like return value, including a
// real streaming ReadableStream body for /api/chat) so the UI components
// barely had to change.
import {
  createSession, deleteAllSessions, deleteSession, ensureSettings, getBootstrap, getRecentMessages,
  getSession, getSessionMessages, insertMessageIfAbsent, patchSession, patchSettings, updateSessionAfterReply,
  upsertMessage, upsertSessionForTurn,
} from "./local-db";
import { anthropicHeaders, CHAT_MODEL, CODE_MODEL, IMAGE_MODEL, LLM_BASE_URL, LLM_KEY_CONFIGURED, LLM_OPENAI_URL, LLM_SETUP_MESSAGE, llmConnectionError, openAiHeaders } from "./llm";
import { RESPONSE_STYLES } from "./prompts";
import { CHAT_TOKEN_LIMIT, CODE_TOKEN_LIMIT } from "./routing";
import type { AiModel, AssistantMode, BootstrapData, ChatMessage, ModelCatalog, ResponseStyle, WorkerHealth } from "./types";

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function newMessage(partial: Partial<ChatMessage> & Pick<ChatMessage, "id" | "sessionId" | "role" | "mode">): ChatMessage {
  return {
    content: "", reasoning: "", modelId: "", attachmentName: null, attachmentData: null, generatedImage: null,
    isError: false, createdAt: new Date().toISOString(), ...partial,
  };
}

// ---------- /api/chat ----------

interface ChatRequestBody {
  sessionId?: string; userMessageId?: string; assistantMessageId?: string; prompt?: string; mode?: AssistantMode;
  temperature?: number; maxTokens?: number; codeMaxTokens?: number; responseStyle?: ResponseStyle;
  userName?: string; attachmentName?: string; attachmentData?: string;
}

function extractContent(data: Record<string, unknown>): { content: string; reasoning: string } {
  if (data.type === "content_block_delta" && data.delta && typeof data.delta === "object") {
    const delta = data.delta as Record<string, unknown>;
    return { content: typeof delta.text === "string" ? delta.text : "", reasoning: typeof delta.thinking === "string" ? delta.thinking : "" };
  }
  const choices = Array.isArray(data.choices) ? data.choices : [];
  const choice = choices[0] && typeof choices[0] === "object" ? choices[0] as Record<string, unknown> : {};
  const deltaSource = choice.delta && typeof choice.delta === "object" ? choice.delta : choice.message && typeof choice.message === "object" ? choice.message : choice;
  const delta = deltaSource as Record<string, unknown>;
  const rawContent = delta.content ?? delta.text ?? data.content ?? data.response ?? "";
  const content = typeof rawContent === "string" ? rawContent : Array.isArray(rawContent)
    ? rawContent.map((part) => part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string" ? (part as Record<string, string>).text : "").join("")
    : "";
  const rawReasoning = delta.reasoning_content ?? delta.reasoning ?? delta.thinking ?? "";
  return { content, reasoning: typeof rawReasoning === "string" ? rawReasoning : "" };
}

function errorText(raw: string, fallback: string): string {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    const error = data.error;
    if (typeof error === "string") return error;
    if (error && typeof error === "object" && typeof (error as Record<string, unknown>).message === "string") return (error as Record<string, string>).message;
    if (typeof data.message === "string") return data.message;
  } catch {
    if (raw.trim()) return raw.slice(0, 500);
  }
  return fallback;
}

async function handleChat(init?: RequestInit): Promise<Response> {
  let body: ChatRequestBody;
  try {
    body = JSON.parse(String(init?.body ?? "{}")) as ChatRequestBody;
  } catch {
    return jsonResponse({ error: "Invalid request body" }, 400);
  }
  const signal = init?.signal as AbortSignal | undefined;
  const prompt = body.prompt?.trim() || (body.attachmentData ? "Analyze this attached image." : "");
  const sessionId = body.sessionId?.trim() || crypto.randomUUID();
  const userMessageId = body.userMessageId?.trim() || crypto.randomUUID();
  const assistantMessageId = body.assistantMessageId?.trim() || crypto.randomUUID();
  const mode: AssistantMode = body.mode === "code" ? "code" : "chat";
  const model = mode === "code" ? CODE_MODEL : CHAT_MODEL;
  const outputLimit = mode === "code"
    ? Math.min(CODE_TOKEN_LIMIT, Math.max(1000, Math.round(Number(body.codeMaxTokens ?? CODE_TOKEN_LIMIT))))
    : Math.min(CHAT_TOKEN_LIMIT, Math.max(256, Math.round(Number(body.maxTokens ?? 2048))));
  const style: ResponseStyle = body.responseStyle === "precise" || body.responseStyle === "creative" ? body.responseStyle : "balanced";
  if (!prompt) return jsonResponse({ error: "Enter a prompt before sending." }, 400);
  if (body.attachmentData && (!body.attachmentData.startsWith("data:image/") || body.attachmentData.length > 8_000_000)) {
    return jsonResponse({ error: "Attachments must be images smaller than about 6 MB." }, 400);
  }

  await upsertSessionForTurn(sessionId, { title: prompt.replace(/\s+/g, " ").slice(0, 64), mode, modelId: model, previewSnippet: prompt.slice(0, 180) });
  const history = (await getRecentMessages(sessionId, 18)).filter((message) => message.id !== userMessageId);
  await insertMessageIfAbsent(newMessage({
    id: userMessageId, sessionId, role: "user", mode, content: prompt, modelId: model,
    attachmentName: body.attachmentName?.slice(0, 180) || null, attachmentData: body.attachmentData || null,
  }));

  if (!LLM_KEY_CONFIGURED) {
    const saved = newMessage({ id: assistantMessageId, sessionId, role: "assistant", mode, content: LLM_SETUP_MESSAGE, modelId: model, isError: true });
    await insertMessageIfAbsent(saved);
    return jsonResponse({ error: LLM_SETUP_MESSAGE, message: saved }, 503);
  }

  const systemDirective = mode === "code"
    ? "You are Regieren Code, a senior software engineer working through a Claude Code-compatible gateway. Reason through architecture and edge cases, provide complete runnable implementations, and never invent APIs. For web prototypes, return one complete fenced html artifact that can run without a build step."
    : "You are Regieren, a thoughtful general AI assistant. Use clear Markdown, be direct about uncertainty, and never fabricate sources or capabilities.";
  const systemPrompt = `${systemDirective}\n${RESPONSE_STYLES[style].directive}${body.userName?.trim() ? `\nAddress the user as ${body.userName.trim().slice(0, 60)} when natural.` : ""}`;
  const conversationMessages: Record<string, unknown>[] = history
    .filter((message) => !message.isError && message.content)
    .map((message) => ({ role: message.role, content: message.content }));
  let currentContent: unknown = prompt;
  if (body.attachmentData) {
    if (mode === "code") {
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/.exec(body.attachmentData);
      if (!match) return jsonResponse({ error: "Claude Code attachments must be base64 PNG, JPEG, WebP, or GIF images." }, 400);
      currentContent = [{ type: "text", text: prompt }, { type: "image", source: { type: "base64", media_type: match[1], data: match[2] } }];
    } else {
      currentContent = [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: body.attachmentData } }];
    }
  }
  conversationMessages.push({ role: "user", content: currentContent });
  const payloadMessages: Record<string, unknown>[] = mode === "code" ? conversationMessages : [{ role: "system", content: systemPrompt }, ...conversationMessages];

  let upstream: globalThis.Response;
  try {
    const headers = mode === "code" ? anthropicHeaders() : openAiHeaders();
    const payload = mode === "code"
      ? { model, system: systemPrompt, messages: payloadMessages, stream: true, temperature: Math.min(1, Math.max(0, Number(body.temperature ?? 0.7))), max_tokens: outputLimit }
      : { model, messages: payloadMessages, stream: true, temperature: Math.min(1.5, Math.max(0, Number(body.temperature ?? 0.7))), max_tokens: outputLimit };
    upstream = await fetch(mode === "code" ? `${LLM_BASE_URL}/v1/messages` : `${LLM_OPENAI_URL}/chat/completions`, {
      method: "POST", headers, body: JSON.stringify(payload), signal, cache: "no-store",
    });
  } catch (error) {
    const detail = llmConnectionError(error);
    const saved = newMessage({ id: assistantMessageId, sessionId, role: "assistant", mode, content: detail, modelId: model, isError: true });
    await insertMessageIfAbsent(saved);
    return jsonResponse({ error: detail, message: saved }, 502);
  }

  if (!upstream.ok) {
    const detail = errorText(await upstream.text(), `The gateway returned HTTP ${upstream.status}. Verify the base URL, route mapping, and provider quota.`);
    const saved = newMessage({ id: assistantMessageId, sessionId, role: "assistant", mode, content: detail, modelId: model, isError: true });
    await insertMessageIfAbsent(saved);
    return jsonResponse({ error: detail, message: saved }, upstream.status);
  }

  const encoder = new TextEncoder();
  const provider = upstream.headers.get("x-routed-via") || upstream.headers.get("x-provider") || "Gateway";
  const resolvedModel = upstream.headers.get("x-model") || model;
  const modelLabel = `${resolvedModel} · ${provider}`;
  let fullContent = "";
  let fullReasoning = "";
  let saved = false;

  const persistAssistant = async (isError = false): Promise<ChatMessage | null> => {
    if (saved) return null;
    saved = true;
    const content = fullContent || (isError ? "The response ended before any content was returned. Please retry or choose another model." : "");
    if (!content && !fullReasoning) return null;
    const row = newMessage({ id: assistantMessageId, sessionId, role: "assistant", mode, content, reasoning: fullReasoning, modelId: modelLabel, isError });
    await upsertMessage(row);
    await updateSessionAfterReply(sessionId, { previewSnippet: (content || fullReasoning).replace(/```[\s\S]*?```/g, "[code]").slice(0, 180), modelId: resolvedModel });
    return row;
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (event: Record<string, unknown>) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`)); } catch { closed = true; }
      };
      send({ type: "meta", sessionId, userMessageId, assistantMessageId, model: modelLabel });
      try {
        const contentType = upstream.headers.get("content-type")?.toLowerCase() || "";
        if (contentType.includes("application/json") && !contentType.includes("text/event-stream")) {
          const raw = await upstream.text();
          const data = JSON.parse(raw) as Record<string, unknown>;
          if (data.error) throw new Error(errorText(raw, "The gateway returned an error."));
          const delta = extractContent(data);
          fullContent += delta.content;
          fullReasoning += delta.reasoning;
          if (delta.content || delta.reasoning) send({ type: "delta", ...delta });
        } else {
          if (!upstream.body) throw new Error("The gateway returned an empty stream.");
          const reader = upstream.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let reachedDone = false;
          const consumeLine = (line: string) => {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) return;
            const raw = trimmed.slice(5).trim();
            if (!raw || raw.startsWith(":")) return;
            if (raw === "[DONE]") { reachedDone = true; return; }
            try {
              const data = JSON.parse(raw) as Record<string, unknown>;
              if (data.error) throw new Error(errorText(raw, "The gateway returned an error."));
              const delta = extractContent(data);
              if (delta.content || delta.reasoning) { fullContent += delta.content; fullReasoning += delta.reasoning; send({ type: "delta", ...delta }); }
            } catch (error) {
              if (!(error instanceof SyntaxError)) throw error;
            }
          };
          while (!reachedDone) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || "";
            for (const line of lines) { consumeLine(line); if (reachedDone) break; }
          }
          if (!reachedDone && buffer.trim()) consumeLine(buffer);
        }
        const isError = !fullContent && !fullReasoning;
        const finalMessage = await persistAssistant(isError);
        send({ type: isError ? "error" : "done", error: isError ? "No response content was returned. Please retry or switch models." : undefined, message: finalMessage });
      } catch (error) {
        const aborted = signal?.aborted || (error instanceof Error && error.name === "AbortError");
        const finalMessage = await persistAssistant(!fullContent);
        send({ type: "error", error: aborted ? "Generation stopped. Partial output was saved." : error instanceof Error ? error.message : "The streaming connection was interrupted.", message: finalMessage, stopped: aborted });
      } finally {
        if (!closed) { closed = true; try { controller.close(); } catch { /* already closed */ } }
      }
    },
    async cancel() {
      try { await upstream.body?.cancel(); } catch { /* already closed */ }
      if (!saved && (fullContent || fullReasoning)) await persistAssistant(false);
    },
  });

  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8" } });
}

// ---------- /api/image ----------

const sizeForRatio: Record<string, string> = {
  "1:1": "1024x1024", "16:9": "1536x1024", "9:16": "1024x1536", "4:3": "1152x864", "3:4": "864x1152",
};

function mimeFromBytes(bytes: Uint8Array): string {
  if (bytes.length > 8 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) return "image/png";
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes.length > 12 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "image/webp";
  if (bytes.length > 6 && String.fromCharCode(...bytes.subarray(0, 3)) === "GIF") return "image/gif";
  return "image/png";
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

async function handleImage(init?: RequestInit): Promise<Response> {
  const signal = init?.signal as AbortSignal | undefined;
  try {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      prompt?: string; sessionId?: string; userMessageId?: string; assistantMessageId?: string; aspectRatio?: string; refine?: boolean;
    };
    const prompt = body.prompt?.trim();
    if (!prompt) return jsonResponse({ error: "Describe the image you want to generate." }, 400);
    const sessionId = body.sessionId || crypto.randomUUID();
    const userMessageId = body.userMessageId || crypto.randomUUID();
    const assistantMessageId = body.assistantMessageId || crypto.randomUUID();
    const aspectRatio = Object.hasOwn(sizeForRatio, String(body.aspectRatio)) ? String(body.aspectRatio) : "1:1";
    const refine = body.refine !== false;
    await upsertSessionForTurn(sessionId, { title: prompt.slice(0, 64), mode: "imagine", modelId: `Gateway · ${aspectRatio}`, previewSnippet: prompt.slice(0, 180) });
    await insertMessageIfAbsent(newMessage({ id: userMessageId, sessionId, role: "user", mode: "imagine", content: prompt, modelId: `${aspectRatio} · ${refine ? "Refined" : "Direct"}` }));

    const saveError = async (detail: string, status = 502) => {
      const row = newMessage({ id: assistantMessageId, sessionId, role: "assistant", mode: "imagine", content: detail, modelId: "Image Studio", isError: true });
      await insertMessageIfAbsent(row);
      return jsonResponse({ error: detail, message: row }, status);
    };

    if (!LLM_KEY_CONFIGURED) return saveError(LLM_SETUP_MESSAGE, 503);

    let renderedPrompt = prompt;
    try {
      if (refine) {
        const refinement = await fetch(`${LLM_OPENAI_URL}/chat/completions`, {
          method: "POST", headers: openAiHeaders(), signal, cache: "no-store",
          body: JSON.stringify({
            model: "auto", stream: false, temperature: 0.7, max_tokens: 500,
            messages: [
              { role: "system", content: "You are an image art director. Rewrite the user's idea as one detailed generation prompt covering subject, composition, lighting, materials, lens or medium, color palette, and exclusions. Return only the prompt, without Markdown or commentary. Never add text or logos unless explicitly requested." },
              { role: "user", content: prompt },
            ],
          }),
        });
        if (!refinement.ok) return saveError(errorText(await refinement.text(), `Prompt refinement returned HTTP ${refinement.status}. Disable refinement to send the prompt directly.`), refinement.status);
        const result = await refinement.json() as { choices?: Array<{ message?: { content?: string } }> };
        const refined = result.choices?.[0]?.message?.content?.trim();
        if (!refined) return saveError("Prompt refinement returned no prompt. Disable refinement or try again.");
        renderedPrompt = refined.slice(0, 8000);
      }

      const response = await fetch(`${LLM_OPENAI_URL}/images/generations`, {
        method: "POST", headers: openAiHeaders(), signal, cache: "no-store",
        body: JSON.stringify({ model: IMAGE_MODEL, prompt: renderedPrompt, n: 1, size: sizeForRatio[aspectRatio], response_format: "b64_json" }),
      });
      if (!response.ok) return saveError(errorText(await response.text(), `Image generation returned HTTP ${response.status}. Enable an image model in the gateway.`), response.status);
      const result = await response.json() as { data?: Array<{ b64_json?: string; url?: string }> };
      const item = result.data?.[0];
      let image = "";
      if (item?.b64_json) {
        const binary = atob(item.b64_json);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        if (bytes.length > 20_000_000) return saveError("The generated image is too large to save in this workspace.");
        image = `data:${mimeFromBytes(bytes)};base64,${bytesToBase64(bytes)}`;
      } else if (item?.url?.startsWith("data:image/")) {
        image = item.url;
      } else if (item?.url?.startsWith("https://")) {
        const download = await fetch(item.url, { signal, cache: "no-store" });
        if (!download.ok) return saveError("The image was generated but its provider URL could not be downloaded.");
        const bytes = new Uint8Array(await download.arrayBuffer());
        if (bytes.length > 20_000_000) return saveError("The generated image is too large to save in this workspace.");
        image = `data:${mimeFromBytes(bytes)};base64,${bytesToBase64(bytes)}`;
      }
      if (!image) return saveError("The gateway returned no image data. Enable an image-capable model and try again.");
      const routed = response.headers.get("x-routed-via") || IMAGE_MODEL;
      const modelLabel = `Gateway · ${routed}`;
      const content = `Generated · ${aspectRatio} · ${sizeForRatio[aspectRatio]}${refine ? `\n\nRefined prompt: ${renderedPrompt}` : ""}`;
      const row = newMessage({ id: assistantMessageId, sessionId, role: "assistant", mode: "imagine", content, modelId: modelLabel, generatedImage: image });
      await insertMessageIfAbsent(row);
      await updateSessionAfterReply(sessionId, { modelId: modelLabel, previewSnippet: `Generated ${aspectRatio} image` });
      return jsonResponse({ message: row, sessionId, userMessageId });
    } catch (error) {
      return saveError(llmConnectionError(error));
    }
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : "Image generation failed" }, 500);
  }
}

// ---------- /api/models ----------

function normalizeModel(value: unknown): AiModel | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const text = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);
  const id = text(row.id || row.model).trim();
  if (!id) return null;
  const architecture = row.architecture && typeof row.architecture === "object" ? row.architecture as Record<string, unknown> : {};
  const limit = row.limit && typeof row.limit === "object" ? row.limit as Record<string, unknown> : {};
  const inputModalities = Array.isArray(architecture.input_modalities) ? architecture.input_modalities : Array.isArray(row.input_modalities) ? row.input_modalities : [];
  const outputModalities = Array.isArray(architecture.output_modalities) ? architecture.output_modalities : [];
  const modality = `${text(architecture.modality)} ${text(row.modality)} ${text(row.type)}`.toLowerCase();
  const idLower = id.toLowerCase();
  const owner = text(row.owned_by || row.provider, "Gateway");
  const provider = owner.replace(/[-_]/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
  const context = Number(row.context_length ?? row.contextLength ?? row.context_window ?? limit.context ?? 0);
  const supportsVision = row.vision === true || modality.includes("image") || inputModalities.includes("image") || /vision|claude|gpt-4o|gemini|pixtral|qwen.*vl|llama-4/.test(idLower);
  return {
    id, name: text(row.name, id.split("/").pop()?.replace(/-/g, " ") || id), provider, providers: ["gateway", owner.toLowerCase()],
    contextLength: context > 0 ? context : null, supportsVision,
    description: text(row.description, outputModalities.includes("image") ? "Connected image model available through your gateway." : "Connected model available through your gateway's fallback chain.").slice(0, 220),
  };
}

async function handleModels(): Promise<Response> {
  if (!LLM_KEY_CONFIGURED) return jsonResponse({ error: LLM_SETUP_MESSAGE }, 503);
  try {
    const response = await fetch(`${LLM_OPENAI_URL}/models?available=true`, { headers: openAiHeaders(), cache: "no-store", signal: AbortSignal.timeout(25_000) });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 400);
      return jsonResponse({ error: detail || `Model discovery returned HTTP ${response.status}. Check the key and base URL.` }, response.status);
    }
    const data = await response.json() as Record<string, unknown> | unknown[];
    const container: Record<string, unknown> = Array.isArray(data) ? { data } : data;
    const rawModels = [container.data, container.models, container.items].find(Array.isArray) as unknown[] | undefined;
    const models = (rawModels ?? []).map(normalizeModel).filter((model): model is AiModel => Boolean(model));
    const autoRoute: AiModel = { id: "auto", name: "Auto · available model", provider: "Gateway", providers: ["gateway"], contextLength: null, supportsVision: true, description: "Automatic routing across currently healthy models in your configured fallback chain. Chat and image requests use this route by default." };
    const unique = [...new Map([autoRoute, ...models].map((model) => [model.id, model])).values()];
    unique.sort((a, b) => a.id === "auto" ? -1 : b.id === "auto" ? 1 : a.id.includes("claude") && !b.id.includes("claude") ? -1 : !a.id.includes("claude") && b.id.includes("claude") ? 1 : a.name.localeCompare(b.name));
    const imageModels = unique.filter((model) => /image|flux|imagen|banana|dall/i.test(model.id)).map((model) => model.id);
    const catalog: ModelCatalog = { models: unique, imageModels, count: unique.length };
    return jsonResponse(catalog);
  } catch (error) {
    return jsonResponse({ error: llmConnectionError(error) }, 502);
  }
}

// ---------- /api/diagnostics ----------

async function handleDiagnostics(): Promise<Response> {
  const startedAt = Date.now();
  const base: WorkerHealth = {
    isOnline: false, keyConfigured: LLM_KEY_CONFIGURED, providerName: "Gateway", baseUrl: LLM_BASE_URL, codeModel: CODE_MODEL, chatModel: CHAT_MODEL,
    imageModels: [], statusText: LLM_KEY_CONFIGURED ? "Checking" : "Key required", latencyMs: 0, checkedAt: Date.now(),
  };
  if (!LLM_KEY_CONFIGURED) return jsonResponse({ ...base, errorDetail: LLM_SETUP_MESSAGE });
  try {
    const response = await fetch(`${LLM_OPENAI_URL}/models?available=true`, { headers: openAiHeaders(), cache: "no-store", signal: AbortSignal.timeout(20_000) });
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const raw = await response.text();
    if (!response.ok) return jsonResponse({ ...base, statusText: response.status === 401 || response.status === 403 ? "Key rejected" : `HTTP ${response.status}`, latencyMs, errorDetail: raw.slice(0, 400) || "The gateway rejected the connection check." });
    const data = JSON.parse(raw) as { data?: Array<{ id?: string }> };
    const ids = (data.data ?? []).map((model) => model.id).filter((id): id is string => Boolean(id));
    return jsonResponse({ ...base, isOnline: true, statusText: "Operational", latencyMs, imageModels: ids.filter((id) => /image|flux|imagen|banana|dall/i.test(id)), checkedAt: Date.now() });
  } catch (error) {
    return jsonResponse({ ...base, statusText: "Unreachable", latencyMs: Math.max(1, Date.now() - startedAt), errorDetail: llmConnectionError(error) });
  }
}

// ---------- /api/settings ----------

async function handleSettings(init?: RequestInit): Promise<Response> {
  try {
    await ensureSettings();
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const settings = await patchSettings(body as never);
    return jsonResponse({ settings });
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : "Could not save settings" }, 400);
  }
}

// ---------- /api/sessions, /api/sessions/{id} ----------

async function handleSessionsRoot(method: string, init?: RequestInit): Promise<Response> {
  if (method === "GET") return jsonResponse(await getBootstrap() satisfies BootstrapData);
  if (method === "POST") {
    try {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: string; title?: string; mode?: string; modelId?: string };
      const session = await createSession(body);
      return jsonResponse({ session }, 201);
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : "Could not create session" }, 400);
    }
  }
  if (method === "DELETE") {
    await deleteAllSessions();
    return jsonResponse({ ok: true });
  }
  return jsonResponse({ error: "Not found" }, 404);
}

async function handleSessionById(id: string, method: string, init?: RequestInit): Promise<Response> {
  if (method === "GET") {
    const session = await getSession(id);
    if (!session) return jsonResponse({ error: "Session not found" }, 404);
    return jsonResponse({ session, messages: await getSessionMessages(id) });
  }
  if (method === "PATCH") {
    try {
      const body = JSON.parse(String(init?.body ?? "{}")) as { title?: string; pinned?: boolean; mode?: string };
      const session = await patchSession(id, body);
      if (!session) return jsonResponse({ error: "Session not found" }, 404);
      return jsonResponse({ session });
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : "Could not update session" }, 400);
    }
  }
  if (method === "DELETE") {
    await deleteSession(id);
    return jsonResponse({ ok: true });
  }
  return jsonResponse({ error: "Not found" }, 404);
}

// ---------- router ----------

export async function localFetch(path: string, init?: RequestInit): Promise<Response> {
  const method = (init?.method || "GET").toUpperCase();
  const url = new URL(path, "http://local");
  const pathname = url.pathname;

  if (pathname === "/api/chat" && method === "POST") return handleChat(init);
  if (pathname === "/api/image" && method === "POST") return handleImage(init);
  if (pathname === "/api/models") return handleModels();
  if (pathname === "/api/diagnostics") return handleDiagnostics();
  if (pathname === "/api/settings" && method === "PATCH") return handleSettings(init);
  if (pathname === "/api/sessions") return handleSessionsRoot(method, init);
  const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
  if (sessionMatch) return handleSessionById(decodeURIComponent(sessionMatch[1]), method, init);

  return jsonResponse({ error: `Unknown local route: ${pathname}` }, 404);
}
