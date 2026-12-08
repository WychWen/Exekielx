import { createServer } from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const host = "127.0.0.1";
const port = Number(process.env.EXEKIELX_GATEWAY_PORT ?? 30144);
const extensionEntry = join(repoRoot, "extensions", "index.ts");
const defaultWorkspace = resolve(process.env.EXEKIELX_WORKSPACE || repoRoot);

const requestContext = new AsyncLocalStorage();
const liveHosts = new Map();
const modelRuntimePromise = ModelRuntime.create();

/** @typedef {{ listeners: Set<(event: Record<string, unknown>) => void>, pendingUi: Map<string, {resolve: (value: unknown) => void, request: Record<string, unknown>}> }} HostState */

function nowIso() {
  return new Date().toISOString();
}

function safeJson(value) {
  return JSON.stringify(value, (_key, item) => {
    if (typeof item === "bigint") return item.toString();
    return item;
  });
}

function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  });
  response.end(payload);
}

function sendText(response, status, text) {
  response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
  });
  response.end(text);
}

function readBody(request) {
  return new Promise((resolveBody, rejectBody) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 16 * 1024 * 1024) {
        rejectBody(new Error("request body too large"));
        request.destroy();
      }
    });
    request.on("end", () => {
      if (!body.trim()) return resolveBody({});
      try {
        resolveBody(JSON.parse(body));
      } catch (error) {
        rejectBody(error);
      }
    });
    request.on("error", rejectBody);
  });
}

function normalizeCwd(input) {
  const cwd = resolve(typeof input === "string" && input.trim() ? input : defaultWorkspace);
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    const error = new Error(`workspace does not exist: ${cwd}`);
    error.statusCode = 400;
    throw error;
  }
  return cwd;
}

function projectName(cwd) {
  return basename(cwd) || cwd;
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (part?.type === "text") return part.text ?? "";
      if (part?.type === "thinking") return part.thinking ?? "";
      if (part?.type === "toolCall") return "";
      return "";
    })
    .join("");
}

function firstUserText(messages) {
  for (const message of messages ?? []) {
    if (message?.role !== "user") continue;
    const text = textFromContent(message.content).trim();
    if (text) return text;
  }
  return "";
}

function titleFromMessages(messages, fallback = "New session") {
  const text = firstUserText(messages).replace(/\s+/g, " ").trim();
  if (!text) return fallback;
  return text.length > 72 ? `${text.slice(0, 71)}…` : text;
}

function serializeSessionInfo(info) {
  const title = info.name?.trim() || titleFromMessagesFromCatalog(info);
  return {
    id: info.id,
    sessionId: info.id,
    title,
    cwd: info.cwd || defaultWorkspace,
    workspacePath: info.cwd || defaultWorkspace,
    path: info.path,
    createdAt: new Date(info.created).getTime(),
    updatedAt: new Date(info.modified).getTime(),
    messageCount: info.messageCount,
    firstMessage: info.firstMessage,
  };
}

function titleFromMessagesFromCatalog(info) {
  const text = (info.firstMessage || "").replace(/\s+/g, " ").trim();
  if (!text || text === "(no messages)") return "New session";
  return text.length > 72 ? `${text.slice(0, 71)}…` : text;
}

async function listAllSessions() {
  const sessions = await SessionManager.listAll();
  return sessions
    .map(serializeSessionInfo)
    .filter((session) => session.cwd && existsSync(session.cwd))
    .sort((left, right) => right.updatedAt - left.updatedAt);
}

async function resolveSessionInfo(sessionId) {
  const sessions = await listAllSessions();
  return sessions.find((session) => session.sessionId === sessionId);
}

function modelSelectionToModel(runtime, selection) {
  if (!selection?.providerId || !selection?.modelId) return undefined;
  return runtime.getModel(selection.providerId, selection.modelId);
}

function normalizeThinkingLevel(level) {
  if (typeof level !== "string") return undefined;
  return ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(level)
    ? level
    : undefined;
}

async function makeResourceLoader(cwd) {
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: getAgentDir(),
    additionalExtensionPaths: existsSync(extensionEntry) ? [extensionEntry] : [],
    noContextFiles: false,
  });
  await loader.reload();
  return loader;
}

class SessionHost {
  constructor(session, meta = {}) {
    this.session = session;
    this.meta = meta;
    this.listeners = new Set();
    this.pendingUi = new Map();
    this.lastEvent = null;
    this.createdAt = Date.now();
    this.disposed = false;
    this.unsubscribe = session.subscribe((event) => this.handleEvent(event));
  }

  get sessionId() {
    return this.session.sessionId;
  }

  get cwd() {
    return this.session.sessionManager.getCwd();
  }

  get title() {
    return (
      this.session.sessionName?.trim() ||
      this.meta.title ||
      titleFromMessages(this.session.messages)
    );
  }

  get sessionFile() {
    return this.session.sessionFile ?? this.meta.path ?? null;
  }

  handleEvent(event) {
    this.lastEvent = event;
    if (event.type === "session_info_changed") {
      this.meta.title = event.name;
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error("[gateway] listener failed", error);
      }
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async requestUi(request) {
    const id = request.id ?? randomUUID();
    const payload = { ...request, id, sessionId: this.sessionId };
    const promise = new Promise((resolvePromise) => {
      this.pendingUi.set(id, { resolve: resolvePromise, request: payload });
    });
    this.handleEvent({ type: "extension_ui_request", ...payload });
    return promise;
  }

  respondUi(id, response) {
    const pending = this.pendingUi.get(id);
    if (!pending) return false;
    this.pendingUi.delete(id);
    pending.resolve(response);
    this.handleEvent({ type: "extension_ui_closed", id, sessionId: this.sessionId });
    return true;
  }

  snapshot() {
    const session = this.session;
    const messages = session.messages ?? [];
    const model = session.model;
    const pendingUi = [...this.pendingUi.values()].map((entry) => entry.request);
    return {
      sessionId: this.sessionId,
      title: this.title,
      cwd: this.cwd,
      workspacePath: this.cwd,
      sessionFile: this.sessionFile,
      model: model
        ? {
            provider: model.provider,
            modelId: model.id,
            name: model.name,
            api: model.api,
            reasoning: model.reasoning,
            thinkingLevelMap: model.thinkingLevelMap,
          }
        : null,
      thinkingLevel: session.thinkingLevel,
      availableThinkingLevels: session.getAvailableThinkingLevels(),
      isStreaming: session.isStreaming,
      isCompacting: session.isCompacting,
      messages,
      tools: session.getActiveToolNames(),
      pendingUi,
      updatedAt: Date.now(),
    };
  }

  async applySelection(selection, thinkingLevel) {
    if (selection?.providerId && selection?.modelId) {
      const runtime = await modelRuntimePromise;
      const model = modelSelectionToModel(runtime, selection);
      if (!model) {
        const error = new Error(`model not found: ${selection.providerId}/${selection.modelId}`);
        error.statusCode = 400;
        throw error;
      }
      if (
        this.session.model?.provider !== model.provider ||
        this.session.model?.id !== model.id
      ) {
        await this.session.setModel(model);
      }
    }
    const requestedThinking = normalizeThinkingLevel(
      selection?.options?.reasoningLevel ?? thinkingLevel,
    );
    if (requestedThinking && requestedThinking !== this.session.thinkingLevel) {
      this.session.setThinkingLevel(requestedThinking);
    }
  }

  async prompt(body) {
    const text = typeof body.text === "string" ? body.text : "";
    if (!text.trim()) {
      const error = new Error("prompt text is required");
      error.statusCode = 400;
      throw error;
    }
    await this.applySelection(body.modelSelection, body.thinkingLevel);
    if (this.session.isStreaming) {
      return this.session.steer(text);
    }
    return requestContext.run(this, async () => {
      // Prompt resolves when the run settles; the HTTP response only reports acceptance.
      void this.session.prompt(text).catch((error) => {
        this.handleEvent({
          type: "prompt_error",
          sessionId: this.sessionId,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      });
      return "started";
    });
  }

  async stop() {
    await this.session.abort();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe?.();
    this.session.dispose();
  }
}

async function createHostForSession({ cwd, selection, thinkingLevel }) {
  const runtime = await modelRuntimePromise;
  const model = modelSelectionToModel(runtime, selection);
  const resourceLoader = await makeResourceLoader(cwd);
  const { session, modelFallbackMessage } = await createAgentSession({
    cwd,
    modelRuntime: runtime,
    resourceLoader,
    sessionManager: SessionManager.create(cwd),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  });
  const resolved = liveHosts.get(session.sessionId);
  if (resolved) {
    session.dispose();
    return resolved;
  }
  const host = new SessionHost(session, { title: "New session" });
  liveHosts.set(host.sessionId, host);
  if (modelFallbackMessage) {
    host.handleEvent({
      type: "session_notice",
      sessionId: host.sessionId,
      message: modelFallbackMessage,
    });
  }
  return host;
}

async function openHostForSession(sessionId) {
  const existing = liveHosts.get(sessionId);
  if (existing && !existing.disposed) return existing;
  const info = await resolveSessionInfo(sessionId);
  if (!info) {
    const error = new Error("session not found");
    error.statusCode = 404;
    throw error;
  }
  const cwd = normalizeCwd(info.cwd);
  const runtime = await modelRuntimePromise;
  const resourceLoader = await makeResourceLoader(cwd);
  const { session } = await createAgentSession({
    cwd,
    modelRuntime: runtime,
    resourceLoader,
    sessionManager: SessionManager.open(info.path),
  });
  const host = new SessionHost(session, info);
  liveHosts.set(host.sessionId, host);
  return host;
}

async function buildBootstrap() {
  const [sessions, runtime] = await Promise.all([listAllSessions(), modelRuntimePromise]);
  const availableModels = await runtime.getAvailable().catch(() => []);
  const models = (availableModels.length > 0 ? availableModels : runtime.getAllModels())
    .map((model) => ({
      provider: model.provider,
      providerName: model.provider,
      modelId: model.id,
      name: model.name ?? model.id,
      reasoning: model.reasoning === true,
      thinkingLevelMap: model.thinkingLevelMap ?? null,
      contextWindow: model.contextWindow ?? null,
    }));
  const projectsByCwd = new Map();
  for (const session of sessions) {
    const existing = projectsByCwd.get(session.cwd);
    if (!existing || session.updatedAt > existing.updatedAt) {
      projectsByCwd.set(session.cwd, {
        id: session.cwd,
        path: session.cwd,
        name: projectName(session.cwd),
        updatedAt: session.updatedAt,
      });
    }
  }
  if (!projectsByCwd.has(defaultWorkspace)) {
    projectsByCwd.set(defaultWorkspace, {
      id: defaultWorkspace,
      path: defaultWorkspace,
      name: projectName(defaultWorkspace),
      updatedAt: Date.now(),
    });
  }
  return {
    gatewayVersion: "0.1.0",
    piVersion: "1.8.0",
    workspace: defaultWorkspace,
    projects: [...projectsByCwd.values()].sort((a, b) => b.updatedAt - a.updatedAt),
    sessions,
    models,
  };
}

function sseWrite(response, event, data) {
  response.write(`event: ${event}\n`);
  response.write(`data: ${safeJson(data)}\n\n`);
}

function openEventStream(request, response, sessionHost) {
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": "*",
    "X-Accel-Buffering": "no",
  });
  response.write(": connected\n\n");
  sseWrite(response, "snapshot", sessionHost.snapshot());

  const unsubscribe = sessionHost.subscribe((event) => {
    sseWrite(response, "agent", event);
  });
  const heartbeat = setInterval(() => {
    sseWrite(response, "heartbeat", { now: Date.now() });
  }, 15_000);

  const close = () => {
    clearInterval(heartbeat);
    unsubscribe();
    try {
      response.end();
    } catch {
      // already closed
    }
  };
  request.on("close", close);
  request.on("aborted", close);
}

async function handleRequest(request, response) {
  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    });
    response.end();
    return;
  }

  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
  const path = url.pathname;

  if (request.method === "GET" && path === "/api/health") {
    sendJson(response, 200, { ok: true, service: "exekielx-gateway", pi: "1.8.0" });
    return;
  }

  if (request.method === "GET" && path === "/api/bootstrap") {
    sendJson(response, 200, await buildBootstrap());
    return;
  }

  if (request.method === "GET" && path === "/api/sessions") {
    sendJson(response, 200, { sessions: await listAllSessions() });
    return;
  }

  if (request.method === "POST" && path === "/api/sessions") {
    const body = await readBody(request);
    const cwd = normalizeCwd(body.cwd);
    const host = await createHostForSession({
      cwd,
      selection: body.modelSelection,
      thinkingLevel: normalizeThinkingLevel(body.thinkingLevel),
    });
    if (typeof body.title === "string" && body.title.trim()) {
      host.session.setSessionName(body.title.trim());
    }
    sendJson(response, 201, host.snapshot());
    return;
  }

  const sessionMatch = path.match(/^\/api\/sessions\/([^/]+)(?:\/(.*))?$/);
  if (sessionMatch) {
    const sessionId = decodeURIComponent(sessionMatch[1]);
    const suffix = sessionMatch[2] ?? "";
    const host = await openHostForSession(sessionId);

    if (request.method === "GET" && suffix === "") {
      sendJson(response, 200, host.snapshot());
      return;
    }
    if (request.method === "GET" && suffix === "events") {
      openEventStream(request, response, host);
      return;
    }
    if (request.method === "POST" && suffix === "prompt") {
      const body = await readBody(request);
      const disposition = await host.prompt(body);
      sendJson(response, 202, { accepted: true, disposition, sessionId });
      return;
    }
    if (request.method === "POST" && suffix === "stop") {
      await host.stop();
      sendJson(response, 200, { ok: true });
      return;
    }
    if (request.method === "POST" && suffix === "model") {
      const body = await readBody(request);
      await host.applySelection(body.modelSelection, body.thinkingLevel);
      sendJson(response, 200, host.snapshot());
      return;
    }
    if (request.method === "POST" && suffix === "ui-response") {
      const body = await readBody(request);
      const id = typeof body.id === "string" ? body.id : "";
      const ok = host.respondUi(id, body.response ?? body);
      sendJson(response, ok ? 200 : 404, { ok });
      return;
    }
    if (request.method === "POST" && suffix === "rename") {
      const body = await readBody(request);
      if (typeof body.title === "string" && body.title.trim()) {
        host.session.setSessionName(body.title.trim());
      }
      sendJson(response, 200, host.snapshot());
      return;
    }
  }

  sendJson(response, 404, { error: "not found" });
}

const server = createServer((request, response) => {
  void handleRequest(request, response).catch((error) => {
    console.error("[gateway] request failed", error);
    if (!response.headersSent) {
      sendJson(response, error.statusCode ?? 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    } else {
      response.end();
    }
  });
});

server.listen(port, host, () => {
  console.log(`[exekielx-gateway] listening on http://${host}:${port}`);
  console.log(`[exekielx-gateway] workspace ${defaultWorkspace}`);
});

function shutdown() {
  for (const host of liveHosts.values()) host.dispose();
  liveHosts.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2_000).unref();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

globalThis.__exekielxHost = {
  async requestUi(request) {
    const host = requestContext.getStore();
    if (!host) {
      throw new Error("no active Exekielx session for extension UI request");
    }
    return host.requestUi(request);
  },
};
