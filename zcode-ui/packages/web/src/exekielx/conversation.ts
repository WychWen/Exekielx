import {
  createGatewaySession,
  eventStreamUrl,
  fetchGatewaySession,
  fetchSessions,
  renameGatewaySession,
  respondGatewayUi,
  sendGatewayPrompt,
  setGatewayModel,
  stopGatewaySession,
  type ExekielxAgentEvent,
  type ExekielxContentPart,
  type ExekielxMessage,
  type ExekielxModelSelection,
  type ExekielxPendingUi,
  type ExekielxSessionSnapshot,
} from "./api.js";

type JsonRecord = Record<string, unknown>;

interface TransportTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

interface RuntimeTool {
  toolCallId: string;
  toolName: string;
  input?: unknown;
  inputText?: string;
  output?: string;
  error?: string;
  status: "inputStreaming" | "pendingApproval" | "running" | "success" | "error" | "cancelled";
  startedAt?: number;
  endedAt?: number;
}

interface SubscriptionState {
  subscriptionId: string;
  sessionId: string;
  topic: string;
  model: SessionModel;
}

interface StreamingState {
  text: string;
  thinking: string;
  error?: string;
  tools: RuntimeTool[];
}

const LOG_EPOCH = `exekielx-${Date.now().toString(36)}`;
const THINKING_LEVEL_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textFromContent(content: ExekielxMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : ""))
    .join("");
}

function thinkingFromContent(content: ExekielxMessage["content"]): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part?.type === "thinking" && typeof part.thinking === "string" ? part.thinking : "",
    )
    .join("");
}

function toolParts(content: ExekielxMessage["content"]): ExekielxContentPart[] {
  if (!Array.isArray(content)) return [];
  return content.filter((part) => part?.type === "toolCall");
}

function formatToolOutput(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function contentTextFromToolResult(message: ExekielxMessage): string {
  return textFromContent(message.content as ExekielxMessage["content"]);
}

function modelSelectionFromSnapshot(
  snapshot: ExekielxSessionSnapshot | null,
): ExekielxModelSelection | undefined {
  if (!snapshot?.model) return undefined;
  return {
    providerId: snapshot.model.provider,
    modelId: snapshot.model.modelId,
    options: { reasoningLevel: snapshot.thinkingLevel },
  };
}

class SessionModel {
  snapshot: ExekielxSessionSnapshot | null = null;
  messages: ExekielxMessage[] = [];
  pendingUi: ExekielxPendingUi[] = [];
  runtimeTools = new Map<string, RuntimeTool>();
  streaming: StreamingState | null = null;
  isStreaming = false;
  lastError: string | null = null;
  revision = 0;

  constructor(readonly sessionId: string) {}

  setSnapshot(snapshot: ExekielxSessionSnapshot) {
    this.snapshot = snapshot;
    this.messages = snapshot.messages ?? [];
    this.pendingUi = snapshot.pendingUi ?? [];
    this.isStreaming = snapshot.isStreaming;
    if (!this.isStreaming) this.streaming = null;
    this.revision += 1;
  }

  addOptimisticUser(text: string) {
    const trimmed = text.trim();
    if (!trimmed) return;
    const exists = this.messages.some(
      (message) => message.role === "user" && textFromContent(message.content).trim() === trimmed,
    );
    if (exists) return;
    this.messages = [
      ...this.messages,
      { role: "user", content: trimmed, timestamp: Date.now() },
    ];
    this.isStreaming = true;
    this.streaming = { text: "", thinking: "", tools: [] };
    this.lastError = null;
    this.revision += 1;
  }

  applyEvent(event: ExekielxAgentEvent) {
    switch (event.type) {
      case "message_start": {
        if (typeof event.message === "object" && event.message?.role === "user") {
          const text = textFromContent(event.message.content);
          if (text.trim()) {
            const exists = this.messages.some(
              (message) =>
                message.role === "user" &&
                textFromContent(message.content).trim() === text.trim(),
            );
            if (!exists) {
              this.messages = [...this.messages, event.message];
            }
          }
        } else if (typeof event.message === "object" && event.message?.role === "assistant") {
          this.streaming = { text: "", thinking: "", tools: [] };
          this.isStreaming = true;
        }
        break;
      }
      case "message_update": {
        const update = event.assistantMessageEvent;
        if (!update) break;
        this.streaming ??= { text: "", thinking: "", tools: [] };
        if (update.type === "text_delta" && typeof update.delta === "string") {
          this.streaming.text += update.delta;
        } else if (update.type === "thinking_delta" && typeof update.delta === "string") {
          this.streaming.thinking += update.delta;
        } else if (update.type === "text_end" && typeof update.content === "string") {
          this.streaming.text = update.content;
        } else if (update.type === "error") {
          this.streaming.error = formatToolOutput(update.error);
        }
        break;
      }
      case "message_end": {
        const message = event.message;
        if (!message || typeof message === "string") break;
        if (message.role === "user") {
          const text = textFromContent(message.content);
          if (
            text.trim() &&
            !this.messages.some(
              (entry) =>
                entry.role === "user" &&
                textFromContent(entry.content).trim() === text.trim(),
            )
          ) {
            this.messages = [...this.messages, message];
          }
        } else if (message.role === "assistant") {
          const text = textFromContent(message.content);
          const thinking = thinkingFromContent(message.content);
          this.streaming = {
            text,
            thinking,
            tools: this.streaming?.tools ?? [],
            ...(message.stopReason === "error"
              ? { error: message.errorMessage ?? "Model request failed" }
              : {}),
          };
          if (message.stopReason === "error") {
            this.lastError = message.errorMessage ?? "Model request failed";
          }
        }
        break;
      }
      case "tool_execution_start": {
        if (!event.toolCallId) break;
        const tool: RuntimeTool = {
          toolCallId: event.toolCallId,
          toolName: event.toolName ?? "tool",
          input: event.args,
          inputText: formatToolOutput(event.args),
          status: "running",
          startedAt: Date.now(),
        };
        this.runtimeTools.set(event.toolCallId, tool);
        this.streaming ??= { text: "", thinking: "", tools: [] };
        if (!this.streaming.tools.some((entry) => entry.toolCallId === event.toolCallId)) {
          this.streaming.tools.push(tool);
        }
        break;
      }
      case "tool_execution_update": {
        if (!event.toolCallId) break;
        const tool = this.runtimeTools.get(event.toolCallId);
        if (!tool) break;
        if (event.partialResult !== undefined) tool.output = formatToolOutput(event.partialResult);
        tool.status = "running";
        break;
      }
      case "tool_execution_end": {
        if (!event.toolCallId) break;
        const tool = this.runtimeTools.get(event.toolCallId) ?? {
          toolCallId: event.toolCallId,
          toolName: event.toolName ?? "tool",
          status: "success",
        };
        tool.status = event.isError ? "error" : "success";
        tool.endedAt = Date.now();
        if (event.result !== undefined) tool.output = formatToolOutput(event.result);
        if (event.isError) tool.error = tool.output || "Tool failed";
        this.runtimeTools.set(event.toolCallId, tool);
        break;
      }
      case "extension_ui_request": {
        if (!event.id || !event.method) break;
        this.pendingUi = [
          ...this.pendingUi.filter((entry) => entry.id !== event.id),
          {
            id: event.id,
            method: event.method,
            title: event.title,
            message:
              typeof event.message === "string"
                ? event.message
                : event.messageText,
            options: event.options,
            placeholder: event.placeholder as string | undefined,
            prefill: event.prefill as string | undefined,
          },
        ];
        break;
      }
      case "extension_ui_closed": {
        if (event.id) this.pendingUi = this.pendingUi.filter((entry) => entry.id !== event.id);
        break;
      }
      case "prompt_error":
      case "startup_error": {
        this.lastError =
          typeof event.errorMessage === "string" ? event.errorMessage : "Agent request failed";
        this.isStreaming = false;
        break;
      }
      case "auto_retry_start": {
        this.isStreaming = true;
        this.lastError =
          typeof event.errorMessage === "string" ? event.errorMessage : this.lastError;
        break;
      }
      case "agent_settled": {
        this.isStreaming = false;
        this.streaming = null;
        break;
      }
      default:
        return;
    }
    this.revision += 1;
  }

  buildSnapshot() {
    const snapshot = this.snapshot;
    const rows: JsonRecord[] = [];
    let rowId = 0;
    let turnIndex = -1;
    let currentTurnId = "";
    let currentTurnStart = Date.now();
    let currentTurnHasError = false;
    const toolRowByCallId = new Map<string, JsonRecord>();
    const latestPlan = this.findLatestPlan();

    const nextRowBase = (createdAt: number) => {
      rowId += 1;
      return {
        rowId,
        turnId: currentTurnId || "turn-0",
        createdAt,
        createdAtSeq: rowId,
      };
    };

    const startTurn = (message: ExekielxMessage) => {
      turnIndex += 1;
      currentTurnId = `turn-${turnIndex}`;
      currentTurnStart = message.timestamp ?? Date.now();
      currentTurnHasError = false;
      rows.push({
        ...nextRowBase(currentTurnStart),
        kind: "turnHeader",
        origin: "userInput",
        executionKind: "agent",
        state: "running",
        startedAt: currentTurnStart,
      });
    };

    const ensureTurn = () => {
      if (!currentTurnId) startTurn({ role: "user", timestamp: Date.now() });
    };

    const addToolRow = (
      toolCallId: string,
      toolName: string,
      input: unknown,
      status: RuntimeTool["status"],
      output?: string,
      error?: string,
      startedAt?: number,
      endedAt?: number,
    ) => {
      const existing = toolRowByCallId.get(toolCallId);
      const base = existing ?? {
        ...nextRowBase(startedAt ?? Date.now()),
        kind: "toolCall",
        toolCallId,
        toolName,
        inputText: input === undefined ? "" : formatToolOutput(input),
        input,
      };
      const next = {
        ...base,
        status,
        ...(output ? { output: { text: output } } : {}),
        ...(error ? { error: { code: "tool_error", message: error } } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(endedAt ? { endedAt } : {}),
      };
      if (existing) {
        const index = rows.indexOf(existing);
        if (index >= 0) rows[index] = next;
      } else {
        rows.push(next);
      }
      toolRowByCallId.set(toolCallId, next);
    };

    for (const message of this.messages) {
      if (message.role === "system" || message.role === "custom") continue;
      if (message.role === "user") {
        startTurn(message);
        rows.push({
          ...nextRowBase(message.timestamp ?? Date.now()),
          kind: "userInput",
          inputKind: "sendText",
          inputOrigin: "desktop",
          origin: "realUser",
          text: textFromContent(message.content),
        });
        continue;
      }
      if (message.role === "assistant") {
        ensureTurn();
        const text = textFromContent(message.content);
        const thinking = thinkingFromContent(message.content);
        const failed = message.stopReason === "error";
        if (failed) currentTurnHasError = true;
        if (thinking) {
          rows.push({
            ...nextRowBase(message.timestamp ?? Date.now()),
            kind: "reasoning",
            text: thinking,
            state: "complete",
          });
        }
        if (text || failed) {
          rows.push({
            ...nextRowBase(message.timestamp ?? Date.now()),
            kind: "assistantText",
            text: text || message.errorMessage || "Model request failed",
            state: failed ? "failed" : "complete",
            ...(message.model ? { model: message.model } : {}),
          });
        }
        for (const part of toolParts(message.content)) {
          const toolCallId = typeof part.id === "string" ? part.id : crypto.randomUUID();
          const toolName = typeof part.name === "string" ? part.name : "tool";
          const runtime = this.runtimeTools.get(toolCallId);
          addToolRow(
            toolCallId,
            toolName,
            part.arguments,
            runtime?.status ?? "success",
            runtime?.output,
            runtime?.error,
            runtime?.startedAt,
            runtime?.endedAt,
          );
        }
        continue;
      }
      if (message.role === "toolResult") {
        ensureTurn();
        const toolCallId = message.toolCallId ?? crypto.randomUUID();
        const output = contentTextFromToolResult(message);
        if (message.isError) currentTurnHasError = true;
        addToolRow(
          toolCallId,
          message.toolName ?? "tool",
          undefined,
          message.isError ? "error" : "success",
          output,
          message.isError ? output || "Tool failed" : undefined,
          message.timestamp,
          message.timestamp,
        );
      }
    }

    if (this.streaming || this.runtimeTools.size > 0) {
      ensureTurn();
      const streaming = this.streaming ?? { text: "", thinking: "", tools: [] };
      if (streaming.thinking) {
        rows.push({
          ...nextRowBase(Date.now()),
          kind: "reasoning",
          text: streaming.thinking,
          state: this.isStreaming ? "streaming" : "complete",
        });
      }
      if (streaming.text || this.isStreaming) {
        rows.push({
          ...nextRowBase(Date.now()),
          kind: "assistantText",
          text: streaming.text,
          state: streaming.error ? "failed" : this.isStreaming ? "streaming" : "complete",
          ...(snapshot?.model?.modelId ? { model: snapshot.model.modelId } : {}),
        });
      }
      for (const tool of this.runtimeTools.values()) {
        addToolRow(
          tool.toolCallId,
          tool.toolName,
          tool.input,
          tool.status,
          tool.output,
          tool.error,
          tool.startedAt,
          tool.endedAt,
        );
      }
    }

    for (const row of rows) {
      if (row.kind !== "turnHeader") continue;
      const isLastTurn = row.turnId === currentTurnId;
      row.state = isLastTurn
        ? currentTurnHasError
          ? "failed"
          : this.isStreaming
            ? "running"
            : "completedSuccess"
        : "completedSuccess";
      if (!this.isStreaming || !isLastTurn) {
        row.endedAt = row.startedAt;
      }
    }

    const model = snapshot?.model;
    const thinkingLevels =
      model?.thinkingLevelMap && typeof model.thinkingLevelMap === "object"
        ? Object.entries(model.thinkingLevelMap)
            .filter(([, value]) => typeof value === "string")
            .map(([key]) => key)
            .sort(
              (left, right) =>
                THINKING_LEVEL_ORDER.indexOf(left) - THINKING_LEVEL_ORDER.indexOf(right),
            )
        : (snapshot?.availableThinkingLevels ?? []);
    const selection = modelSelectionFromSnapshot(snapshot);
    const now = Date.now();
    const totalCount = rows.length;
    return {
      protocolVersion: 1,
      sessionId: this.sessionId,
      logEpoch: LOG_EPOCH,
      seq: this.revision + 1,
      revision: this.revision + 1,
      runtimeInitialization: { status: "ready", attemptId: "exekielx-gateway" },
      control: {
        phase: this.isStreaming
          ? "running"
          : currentTurnHasError
            ? "error"
            : totalCount > 0
              ? "completedSuccess"
              : "draft",
        sessionEnded: !this.isStreaming && totalCount > 0,
        canStop: this.isStreaming,
        stopState: this.isStreaming ? "stoppable" : "idle",
        stopTargetKind: "unknown",
        activeWorks: this.isStreaming
          ? [
              {
                kind: "primaryTurn",
                startedAt: currentTurnStart,
              },
            ]
          : [],
        lastError: this.lastError
          ? {
              code: "agent_error",
              message: this.lastError,
              recoverable: true,
              at: now,
              source: "provider",
            }
          : null,
        apiRetry: null,
      },
      availability: {
        fork: { allowed: false, reasonCode: "unsupported" },
        compact: { allowed: false, reasonCode: "unsupported" },
        switchModelConfig: { allowed: true },
        setFollowupMode: { allowed: true },
        queueEdit: { allowed: false, reasonCode: "unsupported" },
        sendQueuedNow: { allowed: false, reasonCode: "unsupported" },
        pauseGoal: { allowed: false, reasonCode: "unsupported" },
        resumeGoal: { allowed: false, reasonCode: "unsupported" },
        rewindFiles: { allowed: false, reasonCode: "unsupported" },
      },
      inputRouting: { mode: "startNow" },
      meta: {
        title: snapshot?.title ?? "New session",
        titleSource: "default",
      },
      config: {
        ...(selection ? { modelSelection: selection } : {}),
        provider: model?.provider ?? "",
        model: model?.modelId ?? "",
        thought: snapshot?.thinkingLevel ?? "high",
        thoughtLevels: thinkingLevels,
        followupMode: "queue",
        mode: "build",
        planEnabled: false,
      },
      modelTransition: null,
      usage: {
        contextWindow: null,
        cumulative: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      },
      queue: { items: [], autoDrain: true },
      pendingInteractions: this.pendingUi.map((pending) => this.pendingToInteraction(pending)),
      pendingCommands: [],
      backgroundWorks: [],
      completedActivityCount: 0,
      goal: null,
      plan: latestPlan,
      workspaceHookAdmission: null,
      workspaceMcpAdmission: null,
      rows: {
        window: rows,
        totalCount,
        firstRowId: totalCount > 0 ? 1 : null,
      },
      slashCommands: [],
    };
  }

  private pendingToInteraction(pending: ExekielxPendingUi): JsonRecord {
    const base = {
      interactionId: `exekielx-ui-${pending.id}`,
      anchorRowId: null,
      createdAt: Date.now(),
    };
    if (pending.method === "confirm") {
      return {
        ...base,
        kind: "permission",
        payload: {
          kind: "permission",
          toolCallId: pending.id,
          toolName: "permission",
          summary: pending.title ?? "Permission required",
          detail: pending.message ?? "",
          options: [
            {
              optionId: "allow",
              label: "Allow",
              kind: "allowOnce",
              response: { decision: "allow" },
            },
            {
              optionId: "deny",
              label: "Deny",
              kind: "deny",
              response: { decision: "deny" },
            },
          ],
        },
      };
    }
    if (pending.method === "select") {
      return {
        ...base,
        kind: "userInput",
        payload: {
          kind: "userInput",
          prompt: [pending.title, pending.message].filter(Boolean).join("\n\n"),
          freeText: true,
          options: (pending.options ?? []).map((option) => ({
            optionId: option,
            label: option,
          })),
        },
      };
    }
    if (pending.method === "ask") {
      return {
        ...base,
        kind: "userInput",
        payload: {
          kind: "userInput",
          prompt: pending.title ?? pending.message ?? "Choose an answer",
          freeText: true,
          options: (pending.options ?? []).map((option) => ({
            optionId: option,
            label: option,
          })),
        },
      };
    }
    if (pending.method === "input" || pending.method === "editor") {
      return {
        ...base,
        kind: "userInput",
        payload: {
          kind: "userInput",
          prompt: [pending.title, pending.message].filter(Boolean).join("\n\n"),
          freeText: true,
        },
      };
    }
    return {
      ...base,
      kind: "userInput",
      payload: {
        kind: "userInput",
        prompt: pending.title ?? pending.message ?? pending.method,
        freeText: true,
      },
    };
  }

  private findLatestPlan() {
    for (let messageIndex = this.messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
      const message = this.messages[messageIndex];
      if (message?.role !== "assistant") continue;
      for (const part of toolParts(message.content)) {
        if (part.name !== "todo_write" && part.name !== "TodoWrite") continue;
        const todos = isRecord(part.arguments) ? part.arguments.todos : undefined;
        if (!Array.isArray(todos)) continue;
        return {
          items: todos
            .filter(isRecord)
            .map((todo, index) => ({
              id: `todo-${index}`,
              content: typeof todo.content === "string" ? todo.content : String(todo.content ?? ""),
              status:
                todo.status === "completed"
                  ? "completed"
                  : todo.status === "in_progress"
                    ? "inProgress"
                    : "pending",
            })),
          updatedAt: message.timestamp ?? Date.now(),
        };
      }
    }
    return null;
  }
}

export function createExekielxConversationTransport(target: TransportTarget) {
  const frameListeners = new Set<
    (frame: unknown, context?: { deliveryKind?: string }) => void
  >();
  const faultListeners = new Set<(fault: unknown) => void>();
  const runtimeListeners = new Set<(reason?: string) => void>();
  const sessionLifecycleListeners = new Set<(snapshot: unknown) => void>();
  const runtimeLifecycleListeners = new Set<
    (state: "available" | "unavailable") => void
  >();
  const subscriptions = new Map<string, SubscriptionState>();
  const models = new Map<string, SessionModel>();
  const streams = new Map<string, EventSource>();

  const modelFor = (sessionId: string) => {
    let model = models.get(sessionId);
    if (!model) {
      model = new SessionModel(sessionId);
      models.set(sessionId, model);
    }
    return model;
  };

  const emitSnapshot = (subscription: SubscriptionState) => {
    const snapshot = subscription.model.buildSnapshot();
    const frame = {
      topic: subscription.topic,
      subscriptionId: subscription.subscriptionId,
      fromSeq: 0,
      toSeq: snapshot.seq,
      sentAt: Date.now(),
      payload: { kind: "snapshot", snapshot },
    };
    for (const listener of frameListeners) listener(frame, { deliveryKind: "online" });
  };

  const refresh = async (sessionId: string) => {
    const snapshot = await fetchGatewaySession(sessionId);
    modelFor(sessionId).setSnapshot(snapshot);
    const subscription = [...subscriptions.values()].find(
      (entry) => entry.sessionId === sessionId,
    );
    if (subscription) emitSnapshot(subscription);
    return snapshot;
  };

  const ensureStream = (sessionId: string) => {
    if (streams.has(sessionId)) return;
    const source = new EventSource(eventStreamUrl(sessionId));
    streams.set(sessionId, source);
    source.addEventListener("snapshot", (event) => {
      const data = JSON.parse((event as MessageEvent).data) as ExekielxSessionSnapshot;
      modelFor(sessionId).setSnapshot(data);
      for (const subscription of subscriptions.values()) {
        if (subscription.sessionId === sessionId) emitSnapshot(subscription);
      }
    });
    source.addEventListener("agent", (event) => {
      const data = JSON.parse((event as MessageEvent).data) as ExekielxAgentEvent;
      const model = modelFor(sessionId);
      model.applyEvent(data);
      for (const subscription of subscriptions.values()) {
        if (subscription.sessionId === sessionId) emitSnapshot(subscription);
      }
      if (data.type === "agent_settled" || data.type === "prompt_error") {
        void refresh(sessionId).catch(() => undefined);
      }
    });
    source.onerror = () => {
      // EventSource reconnects by itself. A failed connection is not a content fault.
    };
  };

  const closeStreamIfUnused = (sessionId: string) => {
    if ([...subscriptions.values()].some((entry) => entry.sessionId === sessionId)) return;
    const source = streams.get(sessionId);
    source?.close();
    streams.delete(sessionId);
  };

  const interactionResponse = (payload: JsonRecord) => {
    const answer = isRecord(payload.answer) ? payload.answer : {};
    const optionId = typeof answer.optionId === "string" ? answer.optionId : undefined;
    const freeText = typeof answer.freeText === "string" ? answer.freeText : undefined;
    if (optionId === "allow") return { confirmed: true };
    if (optionId === "deny") return { confirmed: false };
    if (freeText !== undefined) return { value: freeText };
    if (optionId) return { value: optionId };
    if (answer.action === "cancel") return { cancelled: true };
    return { cancelled: true };
  };

  return {
    onFrame(listener: (frame: unknown, context?: { deliveryKind?: string }) => void) {
      frameListeners.add(listener);
      return () => frameListeners.delete(listener);
    },
    onAssemblyFault(listener: (fault: unknown) => void) {
      faultListeners.add(listener);
      return () => faultListeners.delete(listener);
    },
    onRuntimeRestart(listener: (reason?: string) => void) {
      runtimeListeners.add(listener);
      return () => runtimeListeners.delete(listener);
    },
    onRuntimeLifecycle(listener: (state: "available" | "unavailable") => void) {
      runtimeLifecycleListeners.add(listener);
      return () => runtimeLifecycleListeners.delete(listener);
    },
    async getSessionLifecycle(sessionId: string) {
      return {
        sessionId,
        state: "ready",
        generation: 1,
        revision: 1,
        lastError: null,
      };
    },
    onSessionLifecycle(listener: (snapshot: unknown) => void) {
      sessionLifecycleListeners.add(listener);
      return () => sessionLifecycleListeners.delete(listener);
    },
    async subscribe(params: { topic: string }) {
      const sessionId = params.topic.slice("conversation/".length);
      const subscriptionId = `sub-${crypto.randomUUID()}`;
      const model = modelFor(sessionId);
      const snapshot = await fetchGatewaySession(sessionId);
      model.setSnapshot(snapshot);
      const subscription: SubscriptionState = {
        subscriptionId,
        sessionId,
        topic: params.topic,
        model,
      };
      subscriptions.set(subscriptionId, subscription);
      ensureStream(sessionId);
      setTimeout(() => {
        if (subscriptions.has(subscriptionId)) emitSnapshot(subscription);
      }, 0);
      return {
        ack: {
          subscriptionId,
          mode: "snapshot",
          logEpoch: LOG_EPOCH,
        },
      };
    },
    activate() {},
    async resync(params: { subscriptionId: string }) {
      const subscription = subscriptions.get(params.subscriptionId);
      if (!subscription) throw new Error("fault.subscription.notOwned");
      await refresh(subscription.sessionId);
      return {
        ack: {
          subscriptionId: params.subscriptionId,
          mode: "snapshot",
          logEpoch: LOG_EPOCH,
        },
      };
    },
    async unsubscribe(subscriptionId: string) {
      const subscription = subscriptions.get(subscriptionId);
      subscriptions.delete(subscriptionId);
      if (subscription) closeStreamIfUnused(subscription.sessionId);
    },
    async sendCommand(envelope: JsonRecord) {
      const type = typeof envelope.type === "string" ? envelope.type : "";
      const commandId = typeof envelope.commandId === "string" ? envelope.commandId : crypto.randomUUID();
      const payload = isRecord(envelope.payload) ? envelope.payload : {};
      const sessionId = typeof envelope.sessionId === "string" ? envelope.sessionId : null;
      const status = (
        result?: JsonRecord,
      ): JsonRecord => ({
        commandId,
        status: "accepted",
        revisionAtDecision: 1,
        ...(result ? { result } : {}),
      });

      if (type === "createSession") {
        const firstInput = isRecord(payload.firstInput) ? payload.firstInput : null;
        const created = await createGatewaySession({
          cwd: target.workspacePath,
          modelSelection: isRecord(firstInput?.modelSelection)
            ? (firstInput.modelSelection as unknown as ExekielxModelSelection)
            : undefined,
        });
        const snapshot = await fetchGatewaySession(created.sessionId);
        modelFor(snapshot.sessionId).setSnapshot(snapshot);
        if (firstInput && typeof firstInput.text === "string" && firstInput.text.trim()) {
          await sendGatewayPrompt(snapshot.sessionId, {
            text: firstInput.text,
            modelSelection: isRecord(firstInput.modelSelection)
              ? (firstInput.modelSelection as unknown as ExekielxModelSelection)
              : undefined,
          });
        }
        return status({ type: "createSession", sessionId: snapshot.sessionId });
      }

      if (!sessionId) {
        return {
          commandId,
          status: "rejected",
          reasonCode: "fault.command.sessionRequired",
          revisionAtDecision: 1,
        };
      }

      if (type === "sendText") {
        const text = typeof payload.text === "string" ? payload.text : "";
        const model = modelFor(sessionId);
        model.addOptimisticUser(text);
        const selection = isRecord(payload.modelSelection)
          ? (payload.modelSelection as unknown as ExekielxModelSelection)
          : undefined;
        await sendGatewayPrompt(sessionId, {
          text,
          modelSelection: selection,
          thinkingLevel:
            typeof payload.thought === "string" ? payload.thought : undefined,
        });
        for (const subscription of subscriptions.values()) {
          if (subscription.sessionId === sessionId) emitSnapshot(subscription);
        }
        return status({
          type: "inputAccepted",
          delivery: "startNow",
          inputId: commandId,
        });
      }

      if (type === "stop") {
        await stopGatewaySession(sessionId);
        return status();
      }

      if (type === "switchModelConfig") {
        const selection =
          typeof payload.provider === "string" && typeof payload.model === "string"
            ? {
                providerId: payload.provider,
                modelId: payload.model,
                options:
                  typeof payload.thought === "string"
                    ? { reasoningLevel: payload.thought }
                    : undefined,
              }
            : undefined;
        await setGatewayModel(sessionId, {
          modelSelection: selection,
          thinkingLevel:
            typeof payload.thought === "string" ? payload.thought : undefined,
        });
        await refresh(sessionId);
        return status();
      }

      if (type === "resolveInteraction") {
        const interactionId =
          typeof payload.interactionId === "string" ? payload.interactionId : "";
        const pendingId = interactionId.replace(/^exekielx-ui-/, "");
        await respondGatewayUi(sessionId, pendingId, interactionResponse(payload));
        const model = modelFor(sessionId);
        model.pendingUi = model.pendingUi.filter((entry) => entry.id !== pendingId);
        for (const subscription of subscriptions.values()) {
          if (subscription.sessionId === sessionId) emitSnapshot(subscription);
        }
        return status();
      }

      if (type === "renameSession") {
        if (typeof payload.title === "string") {
          await renameGatewaySession(sessionId, payload.title);
          await refresh(sessionId);
        }
        return status();
      }

      return status();
    },
    async queryCommands(params: { commands: Array<{ sessionId: string | null; commandId: string }> }) {
      return {
        results: params.commands.map((command) => ({
          key: command,
          result: "unknown" as const,
        })),
      };
    },
    async rowsRange() {
      return {
        rows: [],
        atSeq: 0,
        atRevision: 1,
        atLogEpoch: LOG_EPOCH,
        hasMore: false,
      };
    },
    async plans() {
      return { plans: [], atSeq: 0, atLogEpoch: LOG_EPOCH };
    },
    async fileChanges() {
      return {};
    },
    async fileRewindPreview() {
      return {};
    },
    async workflowRunEvents() {
      return { events: [], hasMore: false };
    },
    async workflowRuns() {
      return { runs: [], hasMore: false };
    },
    async workflowRunArtifacts() {
      return { artifacts: [], hasMore: false };
    },
    async workflowRunArtifactData() {
      return { items: [], itemCount: 0, hasMore: false };
    },
    async workflowRunArtifactRead() {
      throw new Error("fault.unsupported");
    },
    async workflowRunWorkspace() {
      return { entries: [] };
    },
    async workflowRunNodeResult() {
      return { content: "" };
    },
    async attachmentPut() {
      throw new Error("fault.unsupported");
    },
    async attachmentRead() {
      throw new Error("fault.unsupported");
    },
    async attachmentReadRange() {
      throw new Error("fault.unsupported");
    },
    async dispose() {
      for (const source of streams.values()) source.close();
      streams.clear();
      subscriptions.clear();
    },
  };
}

export function createExekielxSessionsIndexTransport(target: TransportTarget) {
  const listeners = new Set<(frame: unknown) => void>();
  let timer: number | null = null;
  let subscriptionId: string | null = null;
  let lastSignature = "";

  const publish = async () => {
    if (!subscriptionId) return;
    const sessions = await fetchSessions();
    const signature = JSON.stringify(sessions.map((session) => [session.sessionId, session.updatedAt]));
    if (signature === lastSignature) return;
    lastSignature = signature;
    const snapshot = {
      protocolVersion: 1,
      workspaceId: target.workspaceIdentity?.trim() || target.workspacePath,
      logEpoch: LOG_EPOCH,
      sessions: sessions.map((session) => ({
        sessionId: session.sessionId,
        workspaceId: session.cwd,
        title: session.title,
        titleSource: "default",
        phase: "completedSuccess",
        sessionEnded: true,
        hasBackgroundWork: false,
        lastActivityAt: session.updatedAt,
        lastAssistantPreview: session.firstMessage,
        createdAt: session.createdAt,
      })),
    };
    const frame = {
      topic: `sessions-index/${snapshot.workspaceId}`,
      subscriptionId,
      fromSeq: 0,
      toSeq: Date.now(),
      sentAt: Date.now(),
      payload: { kind: "snapshot", snapshot },
    };
    for (const listener of listeners) listener(frame);
  };

  return {
    onFrame(listener: (frame: unknown) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onAssemblyFault() {
      return () => {};
    },
    onRuntimeRestart() {
      return () => {};
    },
    onRuntimeLifecycle(listener: (state: "available" | "unavailable") => void) {
      return () => {};
    },
    async subscribe() {
      subscriptionId = `sessions-${crypto.randomUUID()}`;
      setTimeout(() => {
        void publish().catch(() => undefined);
      }, 0);
      timer = window.setInterval(() => {
        void publish().catch(() => undefined);
      }, 3_000);
      return {
        ack: {
          subscriptionId,
          mode: "snapshot",
          logEpoch: LOG_EPOCH,
        },
      };
    },
    activate() {},
    async resync(params: { subscriptionId: string }) {
      subscriptionId = params.subscriptionId;
      await publish();
      return {
        ack: {
          subscriptionId,
          mode: "snapshot",
          logEpoch: LOG_EPOCH,
        },
      };
    },
    async unsubscribe() {
      subscriptionId = null;
      if (timer !== null) window.clearInterval(timer);
      timer = null;
    },
  };
}
