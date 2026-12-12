// IMPORTANT: this module now runs entirely in the browser/WebView (static
// export, no Next.js server). Next.js only inlines env vars prefixed with
// NEXT_PUBLIC_ into the client bundle, and whatever value is set at
// `next build` time gets baked permanently into the shipped Android app.
// That also means the LLM key below is embedded in the APK and can be
// extracted by anyone who has the app file — accepted tradeoff per request.
const rawBaseUrl = process.env.NEXT_PUBLIC_LLM_BASE_URL?.trim() || "http://127.0.0.1:31415";
const normalizedBaseUrl = rawBaseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
const rawKey = process.env.NEXT_PUBLIC_LLM_API_KEY?.trim() || "";

export const LLM_BASE_URL = normalizedBaseUrl;
export const LLM_OPENAI_URL = `${normalizedBaseUrl}/v1`;
export const LLM_API_KEY = rawKey;
export const LLM_KEY_CONFIGURED = Boolean(rawKey) && !/^(PASTE_|YOUR_|REPLACE_|MY_)/i.test(rawKey);
export const CODE_MODEL = process.env.NEXT_PUBLIC_REGIEREN_CODE_MODEL?.trim() || "claude-sonnet-4-5";
export const CHAT_MODEL = process.env.NEXT_PUBLIC_REGIEREN_CHAT_MODEL?.trim() || "auto";
export const IMAGE_MODEL = process.env.NEXT_PUBLIC_REGIEREN_IMAGE_MODEL?.trim() || "auto";
export const LLM_SETUP_MESSAGE = "No LLM key was baked into this build. Rebuild the app with NEXT_PUBLIC_LLM_API_KEY set.";

export function openAiHeaders(): Record<string, string> {
  if (!LLM_KEY_CONFIGURED) throw new Error(LLM_SETUP_MESSAGE);
  return {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${LLM_API_KEY}`,
  };
}

export function anthropicHeaders(): Record<string, string> {
  if (!LLM_KEY_CONFIGURED) throw new Error(LLM_SETUP_MESSAGE);
  return {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "x-api-key": LLM_API_KEY,
    "anthropic-version": "2023-06-01",
  };
}

export function llmConnectionError(error: unknown): string {
  if (error instanceof Error && error.name === "AbortError") return "Generation stopped.";
  if (error instanceof Error && error.message === LLM_SETUP_MESSAGE) return error.message;
  const detail = error instanceof Error ? error.message : "Unknown connection error";
  return `Cannot reach the LLM gateway at ${LLM_BASE_URL} from this device. Make sure the URL is reachable from the phone (not 127.0.0.1) and that it allows cross-origin requests from the app. (${detail})`;
}
