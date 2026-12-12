// Local, on-device replacement for the old src/db/* (Postgres + Drizzle)
// persistence layer. Everything is stored in IndexedDB inside the WebView,
// so the Android app needs no database server and keeps working offline.
import { idbClear, idbDelete, idbDeleteByIndex, idbGet, idbGetAll, idbGetAllByIndex, idbPut, STORES } from "./idb";
import type { AssistantMode, BootstrapData, ChatMessage, ResponseStyle, SessionSummary, ThemeName, WorkspaceSettings } from "./types";

const SETTINGS_ID = "default";

function asMode(value: string): AssistantMode {
  return value === "code" || value === "imagine" ? value : "chat";
}
function asStyle(value: string): ResponseStyle {
  return value === "precise" || value === "creative" ? value : "balanced";
}
function asTheme(value: string): ThemeName {
  return value === "paper" ? "paper" : "carbon";
}

function defaultSettings(): WorkspaceSettings {
  return {
    userName: "",
    responseStyle: "balanced",
    activeMode: "chat",
    selectedModelId: "auto",
    temperature: 0.7,
    maxTokens: 2048,
    codeMaxTokens: 100000,
    aspectRatio: "1:1",
    refineImagePrompt: true,
    theme: "carbon",
  };
}

export async function ensureSettings(): Promise<WorkspaceSettings> {
  const existing = await idbGet<WorkspaceSettings & { id: string }>(STORES.settings, SETTINGS_ID);
  if (existing) {
    return {
      userName: existing.userName ?? "",
      responseStyle: asStyle(existing.responseStyle),
      activeMode: asMode(existing.activeMode),
      selectedModelId: existing.selectedModelId?.startsWith("openrouter/") ? "auto" : existing.selectedModelId || "auto",
      temperature: existing.temperature ?? 0.7,
      maxTokens: existing.maxTokens ?? 2048,
      codeMaxTokens: existing.codeMaxTokens ?? 100000,
      aspectRatio: existing.aspectRatio ?? "1:1",
      refineImagePrompt: existing.refineImagePrompt ?? true,
      theme: asTheme(existing.theme),
    };
  }
  const fresh = defaultSettings();
  await idbPut(STORES.settings, { id: SETTINGS_ID, ...fresh });
  return fresh;
}

export async function patchSettings(updates: Partial<WorkspaceSettings>): Promise<WorkspaceSettings> {
  const current = await ensureSettings();
  const next: WorkspaceSettings = { ...current };
  if (typeof updates.userName === "string") next.userName = updates.userName.trim().slice(0, 60);
  if (updates.responseStyle && ["precise", "balanced", "creative"].includes(updates.responseStyle)) next.responseStyle = updates.responseStyle;
  if (updates.activeMode && ["chat", "code", "imagine"].includes(updates.activeMode)) next.activeMode = updates.activeMode;
  if (typeof updates.selectedModelId === "string" && updates.selectedModelId.trim()) next.selectedModelId = updates.selectedModelId.trim().slice(0, 180);
  if (typeof updates.temperature === "number" && Number.isFinite(updates.temperature)) next.temperature = Math.min(1.5, Math.max(0, updates.temperature));
  if (typeof updates.maxTokens === "number" && Number.isFinite(updates.maxTokens)) next.maxTokens = Math.round(Math.min(8192, Math.max(256, updates.maxTokens)));
  if (typeof updates.codeMaxTokens === "number" && Number.isFinite(updates.codeMaxTokens)) next.codeMaxTokens = Math.round(Math.min(100000, Math.max(1000, updates.codeMaxTokens)));
  if (updates.aspectRatio && ["1:1", "16:9", "9:16", "4:3", "3:4"].includes(updates.aspectRatio)) next.aspectRatio = updates.aspectRatio;
  if (typeof updates.refineImagePrompt === "boolean") next.refineImagePrompt = updates.refineImagePrompt;
  if (updates.theme && ["carbon", "paper"].includes(updates.theme)) next.theme = updates.theme;
  await idbPut(STORES.settings, { id: SETTINGS_ID, ...next });
  return next;
}

export async function getBootstrap(): Promise<BootstrapData> {
  const [settings, allSessions] = await Promise.all([ensureSettings(), idbGetAll<SessionSummary>(STORES.sessions)]);
  const sessions = allSessions
    .sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 100);
  return { settings, sessions };
}

export async function getSession(id: string): Promise<SessionSummary | undefined> {
  return idbGet<SessionSummary>(STORES.sessions, id);
}

export async function getSessionMessages(sessionId: string): Promise<ChatMessage[]> {
  const rows = await idbGetAllByIndex<ChatMessage>(STORES.messages, "sessionId", sessionId);
  return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function getRecentMessages(sessionId: string, limit: number): Promise<ChatMessage[]> {
  const rows = await getSessionMessages(sessionId);
  return rows.slice(Math.max(0, rows.length - limit));
}

export async function createSession(values: { id?: string; title?: string; mode?: string; modelId?: string }): Promise<SessionSummary> {
  const id = values.id?.trim() || crypto.randomUUID();
  const existing = await getSession(id);
  if (existing) return existing;
  const now = new Date().toISOString();
  const session: SessionSummary = {
    id,
    title: values.title?.trim().slice(0, 90) || "Untitled session",
    mode: asMode(String(values.mode)),
    modelId: values.modelId?.slice(0, 180) || "",
    previewSnippet: "New session",
    pinned: false,
    createdAt: now,
    updatedAt: now,
  };
  await idbPut(STORES.sessions, session);
  return session;
}

export async function upsertSessionForTurn(sessionId: string, patch: { title: string; mode: AssistantMode; modelId: string; previewSnippet: string }): Promise<void> {
  const existing = await getSession(sessionId);
  const now = new Date().toISOString();
  const session: SessionSummary = existing
    ? { ...existing, mode: patch.mode, modelId: patch.modelId, previewSnippet: patch.previewSnippet, updatedAt: now }
    : { id: sessionId, title: patch.title, mode: patch.mode, modelId: patch.modelId, previewSnippet: patch.previewSnippet, pinned: false, createdAt: now, updatedAt: now };
  await idbPut(STORES.sessions, session);
}

export async function updateSessionAfterReply(sessionId: string, patch: { previewSnippet?: string; modelId?: string }): Promise<void> {
  const existing = await getSession(sessionId);
  if (!existing) return;
  await idbPut(STORES.sessions, { ...existing, ...patch, updatedAt: new Date().toISOString() });
}

export async function patchSession(id: string, updates: { title?: string; pinned?: boolean; mode?: string }): Promise<SessionSummary | undefined> {
  const existing = await getSession(id);
  if (!existing) return undefined;
  const next: SessionSummary = { ...existing, updatedAt: new Date().toISOString() };
  if (typeof updates.title === "string" && updates.title.trim()) next.title = updates.title.trim().slice(0, 90);
  if (typeof updates.pinned === "boolean") next.pinned = updates.pinned;
  if (updates.mode && ["chat", "code", "imagine"].includes(updates.mode)) next.mode = asMode(updates.mode);
  await idbPut(STORES.sessions, next);
  return next;
}

export async function deleteSession(id: string): Promise<void> {
  await idbDelete(STORES.sessions, id);
  await idbDeleteByIndex(STORES.messages, "sessionId", id);
}

export async function deleteAllSessions(): Promise<void> {
  await idbClear(STORES.sessions);
  await idbClear(STORES.messages);
}

export async function insertMessageIfAbsent(message: ChatMessage): Promise<void> {
  const existing = await idbGet<ChatMessage>(STORES.messages, message.id);
  if (existing) return;
  await idbPut(STORES.messages, message);
}

export async function upsertMessage(message: ChatMessage): Promise<void> {
  await idbPut(STORES.messages, message);
}

export { SETTINGS_ID };
