export interface ExekielxModel {
  provider: string;
  providerName: string;
  modelId: string;
  name: string;
  reasoning: boolean;
  thinkingLevelMap: Record<string, string | null> | null;
  contextWindow: number | null;
}

export interface ExekielxProject {
  id: string;
  path: string;
  name: string;
  updatedAt: number;
}

export interface ExekielxSessionInfo {
  id: string;
  sessionId: string;
  title: string;
  cwd: string;
  workspacePath: string;
  path: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  firstMessage: string;
}

export interface ExekielxBootstrap {
  gatewayVersion: string;
  piVersion: string;
  workspace: string;
  projects: ExekielxProject[];
  sessions: ExekielxSessionInfo[];
  models: ExekielxModel[];
}

export interface ExekielxModelSelection {
  providerId: string;
  modelId: string;
  options?: Record<string, unknown>;
}

export interface ExekielxContentPart {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ExekielxMessage {
  role: string;
  content?: string | ExekielxContentPart[];
  timestamp?: number;
  model?: string;
  provider?: string;
  stopReason?: string;
  errorMessage?: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  details?: unknown;
  command?: string;
  output?: string;
  [key: string]: unknown;
}

export interface ExekielxPendingUi {
  id: string;
  method: string;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  [key: string]: unknown;
}

export interface ExekielxSessionSnapshot {
  sessionId: string;
  title: string;
  cwd: string;
  workspacePath: string;
  sessionFile: string | null;
  model: {
    provider: string;
    modelId: string;
    name?: string;
    reasoning?: boolean;
    thinkingLevelMap?: Record<string, string | null> | null;
  } | null;
  thinkingLevel: string;
  availableThinkingLevels: string[];
  isStreaming: boolean;
  isCompacting: boolean;
  messages: ExekielxMessage[];
  tools: string[];
  pendingUi: ExekielxPendingUi[];
  updatedAt: number;
}

export interface ExekielxAgentEvent {
  type: string;
  sessionId?: string;
  message?: ExekielxMessage | string;
  assistantMessageEvent?: {
    type: string;
    delta?: string;
    content?: string;
    contentIndex?: number;
    id?: string;
    toolName?: string;
    toolCall?: ExekielxContentPart;
    reason?: string;
    error?: unknown;
  };
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  partialResult?: unknown;
  result?: unknown;
  isError?: boolean;
  durationMs?: number;
  errorMessage?: string;
  id?: string;
  method?: string;
  title?: string;
  messageText?: string;
  options?: string[];
  [key: string]: unknown;
}

const API_BASE = (import.meta.env.VITE_EXEKIELX_API as string | undefined) ?? "/exekielx-api";

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (!response.ok) {
    let detail = response.statusText;
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === "string") detail = body.error;
    } catch {
      // keep status text
    }
    throw new Error(detail || `gateway request failed (${response.status})`);
  }
  return (await response.json()) as T;
}

export function apiUrl(path: string): string {
  return `${API_BASE}${path}`;
}

export function fetchBootstrap(): Promise<ExekielxBootstrap> {
  return requestJson<ExekielxBootstrap>("/bootstrap");
}

export function fetchSessions(): Promise<ExekielxSessionInfo[]> {
  return requestJson<{ sessions: ExekielxSessionInfo[] }>("/sessions").then(
    (result) => result.sessions,
  );
}

export function createGatewaySession(params: {
  cwd?: string;
  title?: string;
  modelSelection?: ExekielxModelSelection;
  thinkingLevel?: string;
}): Promise<ExekielxSessionSnapshot> {
  return requestJson<ExekielxSessionSnapshot>("/sessions", {
    method: "POST",
    body: JSON.stringify(params),
  });
}

export function fetchGatewaySession(sessionId: string): Promise<ExekielxSessionSnapshot> {
  return requestJson<ExekielxSessionSnapshot>(`/sessions/${encodeURIComponent(sessionId)}`);
}

export function sendGatewayPrompt(
  sessionId: string,
  params: {
    text: string;
    modelSelection?: ExekielxModelSelection;
    thinkingLevel?: string;
  },
): Promise<{ accepted: boolean; disposition?: string }> {
  return requestJson(`/sessions/${encodeURIComponent(sessionId)}/prompt`, {
    method: "POST",
    body: JSON.stringify(params),
  });
}

export function stopGatewaySession(sessionId: string): Promise<{ ok: boolean }> {
  return requestJson(`/sessions/${encodeURIComponent(sessionId)}/stop`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function setGatewayModel(
  sessionId: string,
  params: { modelSelection?: ExekielxModelSelection; thinkingLevel?: string },
): Promise<ExekielxSessionSnapshot> {
  return requestJson(`/sessions/${encodeURIComponent(sessionId)}/model`, {
    method: "POST",
    body: JSON.stringify(params),
  });
}

export function renameGatewaySession(
  sessionId: string,
  title: string,
): Promise<ExekielxSessionSnapshot> {
  return requestJson(`/sessions/${encodeURIComponent(sessionId)}/rename`, {
    method: "POST",
    body: JSON.stringify({ title }),
  });
}

export function respondGatewayUi(
  sessionId: string,
  id: string,
  response: Record<string, unknown>,
): Promise<{ ok: boolean }> {
  return requestJson(`/sessions/${encodeURIComponent(sessionId)}/ui-response`, {
    method: "POST",
    body: JSON.stringify({ id, response }),
  });
}

export function eventStreamUrl(sessionId: string): string {
  return apiUrl(`/sessions/${encodeURIComponent(sessionId)}/events`);
}

export function preferredModel(bootstrap: ExekielxBootstrap): ExekielxModel | undefined {
  return (
    bootstrap.models.find(
      (model) =>
        model.provider === "magpie" &&
        model.modelId === "workbuddy/deepseek-v4.1-flash",
    ) ??
    bootstrap.models.find(
      (model) =>
        model.provider === "magpie" && model.modelId === "workbuddy/hy4flash-free",
    ) ??
    bootstrap.models.find(
      (model) =>
        model.provider === "magpie" &&
        model.modelId.toLowerCase().includes("deepseek-v4.1-flash"),
    ) ??
    bootstrap.models.find((model) => model.provider === "magpie") ??
    bootstrap.models[0]
  );
}
