import { createExekielxConversationTransport, createExekielxSessionsIndexTransport } from "./conversation.js";
import {
  createGatewaySession,
  fetchSessions,
  preferredModel,
  renameGatewaySession,
  stopGatewaySession,
  type ExekielxBootstrap,
  type ExekielxModel,
  type ExekielxModelSelection,
  type ExekielxSessionInfo,
} from "./api.js";

type ServiceBag = Record<string, any>;

function withFallback<T extends object>(base: T | undefined, overrides: Record<string, any>): T {
  return new Proxy(overrides, {
    get(target, property, receiver) {
      if (property in target) return Reflect.get(target, property, receiver);
      if (!base) return undefined;
      return Reflect.get(base as object, property, base);
    },
  }) as T;
}

function providerId(model: ExekielxModel): string {
  return model.provider || "pi";
}

function reasoningValues(model: ExekielxModel): string[] {
  const order = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  if (!model.thinkingLevelMap) return model.reasoning ? ["low", "high"] : [];
  return Object.entries(model.thinkingLevelMap)
    .filter(([, mapped]) => typeof mapped === "string")
    .map(([level]) => level)
    .sort((left, right) => order.indexOf(left) - order.indexOf(right));
}

function selectedModel(bootstrap: ExekielxBootstrap): ExekielxModel | undefined {
  return preferredModel(bootstrap);
}

function buildSelection(bootstrap: ExekielxBootstrap): ExekielxModelSelection {
  const model = selectedModel(bootstrap);
  return {
    providerId: model ? providerId(model) : "pi",
    modelId: model?.modelId ?? "",
    options: {
      reasoningLevel: reasoningValues(model ?? ({} as ExekielxModel)).includes("high")
        ? "high"
        : "low",
    },
  };
}

function buildProviders(bootstrap: ExekielxBootstrap) {
  const grouped = new Map<string, ExekielxModel[]>();
  for (const model of bootstrap.models) {
    const id = providerId(model);
    const models = grouped.get(id) ?? [];
    models.push(model);
    grouped.set(id, models);
  }
  return [...grouped.entries()].map(([id, models]) => ({
    providerId: id,
    providerName: id === "magpie" ? "pi local" : id,
    templateId: "custom",
    config: {
      api: { type: "anthropic-messages", baseUrl: "http://127.0.0.1:3425" },
    },
    models: models.map((model) => ({
      modelId: model.modelId,
      config: {
        enabled: true,
        optionSpecs: {
          reasoningLevel: {
            values: reasoningValues(model),
            ...(reasoningValues(model).length > 0
              ? { default: reasoningValues(model).includes("high") ? "high" : reasoningValues(model)[0] }
              : {}),
          },
        },
      },
    })),
  }));
}

function taskFromSession(session: ExekielxSessionInfo, bootstrap: ExekielxBootstrap) {
  const model = selectedModel(bootstrap);
  return {
    taskId: session.sessionId,
    traceId: session.sessionId,
    title: session.title,
    workspacePath: session.cwd,
    cwd: session.cwd,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    mode: "build" as const,
    // ZCode's model picker gates registry catalog groups on its built-in agent provider ids.
    // The actual provider/model still comes from the pi snapshot; this value is presentation-only.
    provider: "glm",
    ...(model ? { model: model.modelId } : {}),
    projectId: session.cwd,
    hostId: "local",
    pinned: false,
    archived: false,
    status: "completed" as const,
  };
}

function buildProject(bootstrap: ExekielxBootstrap, project: ExekielxBootstrap["projects"][number]) {
  return {
    id: project.path,
    hostId: "local",
    name: project.name,
    nameOverridden: false,
    roots: [{ rootPath: project.path, position: 0, isPrimary: true }],
    position: 0,
    pinned: false,
    deleted: false,
    primaryRootStatus: "available" as const,
    createdAt: project.updatedAt,
    updatedAt: project.updatedAt,
  };
}

function buildProjectService(base: ServiceBag, bootstrap: ExekielxBootstrap) {
  const fallbackProject =
    bootstrap.projects.find((project) => project.path === bootstrap.workspace) ?? bootstrap.projects[0];
  return {
    readDirectory: async () => ({ path: bootstrap.workspace, entries: [] }),
    readProjects: async () => bootstrap.projects.map((project) => buildProject(bootstrap, project)),
    readTree: async () => {
      const sessions = await fetchSessions().catch(() => bootstrap.sessions);
      return {
        projects: bootstrap.projects.map((project) => buildProject(bootstrap, project)),
        tasks: sessions.map((session) => taskFromSession(session, bootstrap)),
      };
    },
    saveProject: async (input: Record<string, unknown>) => {
      const path =
        typeof input.primaryRoot === "string"
          ? input.primaryRoot
          : Array.isArray(input.roots) && typeof input.roots[0] === "string"
            ? input.roots[0]
            : bootstrap.workspace;
      return buildProject(bootstrap, {
        id: String(input.id ?? path),
        path,
        name: typeof input.name === "string" ? input.name : path.split("/").pop() || path,
        updatedAt: Date.now(),
      });
    },
    deleteProject: async () => {},
    restoreProject: async () => fallbackProject ? buildProject(bootstrap, fallbackProject) : undefined,
    moveTask: async () => {},
    reorderProjects: async () => {},
    prepareSession: async (params?: { projectId?: string }) => {
      const project =
        bootstrap.projects.find((entry) => entry.id === params?.projectId) ?? fallbackProject;
      return {
        workspacePath: project?.path ?? bootstrap.workspace,
        projectId: project?.path ?? null,
        additionalDirectories: [],
      };
    },
    measureProjectData: async () => ({ projects: [] }),
    deleteProjectData: async () => ({ deleted: false }),
    resolveSessionDirectories: async (task: { taskId: string; workspacePath?: string }) => {
      const sessions = await fetchSessions().catch(() => bootstrap.sessions);
      const session = sessions.find((entry) => entry.sessionId === task.taskId);
      return {
        workspacePath: session?.cwd ?? task.workspacePath ?? bootstrap.workspace,
        projectId: session?.cwd ?? null,
        additionalDirectories: [],
      };
    },
  };
}

function buildTaskService(base: ServiceBag, bootstrap: ExekielxBootstrap) {
  const readSessions = async () => fetchSessions().catch(() => bootstrap.sessions);
  return withFallback(base.zcodeTaskService, {
    initialize: async () => ({ available: true, version: "pi 1.8.0" }),
    releaseWorkspacePreparation: async () => {},
    checkCodexConnectivity: async () => ({ ok: true }),
    listTasks: async () => (await readSessions()).map((session) => taskFromSession(session, bootstrap)),
    listPinnedTaskIds: async () => [],
    listPinnedTasks: async () => [],
    listTaskList: async () => ({
      items: (await readSessions()).map((session) => taskFromSession(session, bootstrap)),
      total: (await readSessions()).length,
      hasMore: false,
    }),
    listArchivedTasks: async () => [],
    listDeletedTaskIds: async () => [],
    listActiveTaskIds: async () => [],
    getTaskSnapshot: async () => null,
    getTaskSnapshotWithEtag: async () => ({ snapshot: null }),
    getTaskSnapshotBody: async () => null,
    getTaskSnapshotRef: async () => null,
    getTaskSnapshotToolCallsSlice: async () => null,
    getTaskMeta: async (params: { taskId: string }) => {
      const session = (await readSessions()).find((entry) => entry.sessionId === params.taskId);
      return session ? taskFromSession(session, bootstrap) : null;
    },
    renameTask: async (params: { taskId: string; title: string }) => {
      await renameGatewaySession(params.taskId, params.title);
      const session = (await readSessions()).find((entry) => entry.sessionId === params.taskId);
      return {
        ...(session ? taskFromSession(session, bootstrap) : taskFromSession(
          {
            id: params.taskId,
            sessionId: params.taskId,
            title: params.title,
            cwd: bootstrap.workspace,
            workspacePath: bootstrap.workspace,
            path: "",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messageCount: 0,
            firstMessage: "",
          },
          bootstrap,
        )),
        title: params.title,
      };
    },
    getTaskTokenUsage: async (params: { taskId: string }) => ({
      sessionId: params.taskId,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      modelRequestCount: 0,
      modelErrorCount: 0,
      inputBaselineBySource: {},
    }),
    getTaskConfigOptions: async () => [],
    getTaskModelSelection: async () => buildSelection(bootstrap),
    stopGeneration: async (params: { taskId: string }) => {
      await stopGatewaySession(params.taskId);
    },
    deleteTask: async () => {},
    archiveTask: async (params: { taskId: string }) => {
      const session = (await readSessions()).find((entry) => entry.sessionId === params.taskId);
      return session ? taskFromSession(session, bootstrap) : null;
    },
    unarchiveTask: async (params: { taskId: string }) => {
      const session = (await readSessions()).find((entry) => entry.sessionId === params.taskId);
      return session ? taskFromSession(session, bootstrap) : null;
    },
    setTaskPinned: async (params: { taskId: string }) => {
      const session = (await readSessions()).find((entry) => entry.sessionId === params.taskId);
      return session ? taskFromSession(session, bootstrap) : null;
    },
    setTaskUnread: async (params: { taskId: string }) => {
      const session = (await readSessions()).find((entry) => entry.sessionId === params.taskId);
      return session ? taskFromSession(session, bootstrap) : null;
    },
  });
}

function buildAgentService(base: ServiceBag, bootstrap: ExekielxBootstrap) {
  return withFallback(base.zcodeAgentService, {
    initialize: async () => ({ available: true, version: "pi 1.8.0" }),
    prepareStorage: async () => {},
    getStorageStartupState: async () => ({ state: "ready" }),
    disposeAll: () => {},
    disposeWorkspace: async () => {},
    syncAppRuntimePreferences: async () => {},
    syncDynamicWorkflowUserMode: async () => {},
    getWorkspaceRuntimeIdentity: async () => ({
      workspaceKey: bootstrap.workspace,
      runtimeEpoch: 1,
    }),
    ensureSessionReady: async () => {},
    stopSessionRuntime: async () => {},
    restartSessionRuntime: async () => {},
    getSessionLifecycle: async (params: { sessionId: string }) => ({
      sessionId: params.sessionId,
      state: "ready",
      generation: 1,
      revision: 1,
      lastError: null,
    }),
    onDynamicSessionLifecycle: () => ({ dispose() {} }),
    onDynamicConversationFrame: () => ({ dispose() {} }),
    onDynamicSessionsIndexFrame: () => ({ dispose() {} }),
    onDynamicWorkspaceConfigFrame: () => ({ dispose() {} }),
    onDynamicLocalTtftFacts: () => ({ dispose() {} }),
    onAgentRuntimeRestarted: () => ({ dispose() {} }),
    onAgentRuntimeLifecycle: () => ({ dispose() {} }),
    hasActiveCuaOperationTurn: () => false,
    __createConversationTransport: (target: {
      workspacePath: string;
      workspaceIdentity?: string;
    }) => createExekielxConversationTransport(target),
    __createSessionsIndexTransport: (target: {
      workspacePath: string;
      workspaceIdentity?: string;
    }) => createExekielxSessionsIndexTransport(target),
  });
}

export function createExekielxServices(base: ServiceBag, bootstrap: ExekielxBootstrap): ServiceBag {
  const selection = buildSelection(bootstrap);
  const providers = buildProviders(bootstrap);
  const activeModel = selectedModel(bootstrap);
  const user = {
    id: "exekielx-local",
    username: "local",
    displayName: "Local",
  };
  let modelSelectionRevision = 1;
  const completeSelection = (
    candidate: ExekielxModelSelection | null | undefined,
  ): ExekielxModelSelection | undefined => {
    if (!candidate?.providerId || !candidate.modelId) return undefined;
    const model = bootstrap.models.find(
      (entry) =>
        entry.provider === candidate.providerId && entry.modelId === candidate.modelId,
    );
    if (!model) return undefined;
    const levels = reasoningValues(model);
    const requested = candidate.options?.reasoningLevel;
    const reasoningLevel =
      typeof requested === "string" && levels.includes(requested)
        ? requested
        : levels.includes("high")
          ? "high"
          : levels[0];
    return {
      providerId: candidate.providerId,
      modelId: candidate.modelId,
      ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
    };
  };
  const resolveModelSelectionView = (input?: {
    selection?: ExekielxModelSelection | null;
  }) => {
    const requested = completeSelection(input?.selection);
    const effectiveSelection =
      input?.selection === undefined ? selection : (requested ?? undefined);
    modelSelectionRevision += 1;
    return {
      revision: modelSelectionRevision,
      selection: effectiveSelection ?? null,
      preferredSelection: selection,
      ...(effectiveSelection ? { effectiveSelection } : {}),
      providers,
    };
  };
  const services: ServiceBag = {
    ...base,
    projectService: buildProjectService(base, bootstrap),
    taskGroupService: {
      read: async () => ({ groups: [], members: [], order: [] }),
      save: async (input: { id?: string; title?: string; color?: string }) => ({
        id: input.id ?? crypto.randomUUID(),
        title: input.title ?? "Group",
        color: input.color ?? "gray",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
      ungroup: async () => {},
      move: async () => {},
      admit: async () => {},
    },
    zcodeTaskService: buildTaskService(base, bootstrap),
    zcodeAgentService: buildAgentService(base, bootstrap),
    zcodeSessionService: withFallback(base.zcodeSessionService, {
      initializeWorkspace: async (params: {
        workspacePath: string;
        workspaceIdentity?: string;
      }) => ({
        available: true,
        workspaceKey: params.workspaceIdentity?.trim() || params.workspacePath,
        protocolName: "pi",
        protocolVersion: 1,
        transportKind: "stdio",
      }),
      getWorkspaceRuntimeIdentity: async (params: {
        workspacePath: string;
        workspaceIdentity?: string;
      }) => ({
        generation: 1,
        identity: "exekielx-local-pi",
        workspaceKey: params.workspaceIdentity?.trim() || params.workspacePath,
      }),
      readWorkspacePresentation: async (params: {
        workspacePath: string;
        workspaceIdentity?: string;
      }) => ({
        workspace: {
          workspacePath: params.workspacePath,
          ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
          workspaceKey: params.workspaceIdentity?.trim() || params.workspacePath,
        },
        mode: "build",
        slashCommands: [],
      }),
      createSession: async () => {
        throw new Error("legacy zcodeSessionService.createSession is not used by the pi adapter");
      },
      resumeSession: async () => {
        throw new Error("legacy zcodeSessionService.resumeSession is not used by the pi adapter");
      },
      listSessions: async () =>
        (await fetchSessions()).map((session) => ({
          id: session.sessionId,
          cwd: session.cwd,
          name: session.title,
          created: new Date(session.createdAt).toISOString(),
          modified: new Date(session.updatedAt).toISOString(),
          messageCount: session.messageCount,
        })),
      readSession: async () => {
        throw new Error("legacy zcodeSessionService.readSession is not used by the pi adapter");
      },
      readSessionMessages: async () => [],
      readSessionEvents: async () => [],
      promoteDeferredDraftSession: async () => {},
      closeSession: async () => {},
      closeDeferredDraftSession: async () => true,
      setModel: async () => {
        throw new Error("legacy zcodeSessionService.setModel is not used by the pi adapter");
      },
      setThoughtLevel: async () => {
        throw new Error("legacy zcodeSessionService.setThoughtLevel is not used by the pi adapter");
      },
      setMode: async () => {
        throw new Error("legacy zcodeSessionService.setMode is not used by the pi adapter");
      },
      respondProviderRuntimeHeaders: async () => {},
    }),
    fileService: {
      ...base.fileService,
      readdir: async (params: { path?: string }) => ({
        path: params.path ?? bootstrap.workspace,
        entries: [],
      }),
      stat: async () => ({
        exists: true,
        isDirectory: true,
        isFile: false,
      }),
      checkFilesExist: async () => [],
      resolvePath: async (params: { path: string }) => ({
        path: params.path.replace(/^~/, ""),
      }),
      createDefaultWorkspace: async () => bootstrap.workspace,
      ensureConversationWorkspace: async () => bootstrap.workspace,
      createScratchWorkspace: async () => bootstrap.workspace,
      readTextFile: async () => "",
      searchWorkspaceFiles: async () => [],
      listWorkspaceFilesRange: async () => ({ entries: [], hasMore: false }),
      listWorkspaceFilesLength: async () => 0,
    },
    modelSelectionService: withFallback(base.modelSelectionService, {
      getView: async (input?: { selection?: ExekielxModelSelection | null }) =>
        resolveModelSelectionView(input),
      onDidChange: () => ({ dispose() {} }),
    }),
    providerSettingsService: withFallback(base.providerSettingsService, {
      getView: async () => ({
        revision: 1,
        providerTemplates: [],
        providerOrder: providers.map((provider) => provider.providerId),
        providers: providers.map((provider) => ({
          ...provider,
          enabled: true,
          executable: true,
          effectiveConfig: provider.config,
          issues: [],
          models: provider.models.map((model) => ({
            kind: "candidate",
            modelId: model.modelId,
            builtin: true,
            effectiveBuiltinConfig: model.config,
            effectiveConfig: model.config,
            enabled: true,
            executable: true,
            selectable: true,
            issues: [],
          })),
        })),
      }),
      refresh: async () => ({
        revision: 1,
        providerTemplates: [],
        providerOrder: providers.map((provider) => provider.providerId),
        providers: [],
      }),
      testModelConnectivity: async () => ({ results: [] }),
      onDidChange: () => ({ dispose() {} }),
    }),
    oauthService: withFallback(base.oauthService, {
      getProviders: async () => [
        { id: "exekielx-local", displayName: "Local pi", enabled: true, order: 0 },
      ],
      getActiveProvider: async () => "exekielx-local",
      restoreCachedSession: async () => user,
      restoreCachedSessionState: async () => ({ status: "authenticated", userInfo: user }),
      restoreSession: async () => user,
      logout: async () => {},
      logoutAll: async () => {},
      cancelPending: async () => {},
      refreshToken: async () => {},
    }),
    settingService: withFallback(base.settingService, {
      get: async () => ({
        ...(await base.settingService.get()),
        recentProjects: bootstrap.projects.map((project) => project.path),
      }),
      update: async () => {},
      updateDataBaseDir: async () => {},
      getUserInstructions: async () => "",
      saveUserInstructions: async () => {},
    }),
    pluginsService: withFallback(base.pluginsService, {
      list: async () => [],
    }),
    skillsService: withFallback(base.skillsService, {
      list: async () => ({
        skills: [],
        capability: { userScopeAvailable: false, userScopeReason: "local_pi" },
        diagnostics: [],
      }),
    }),
    subagentsService: withFallback(base.subagentsService, {
      list: async () => ({ agents: [], capability: { supported: false } }),
    }),
    commandsService: withFallback(base.commandsService, {
      list: async () => ({
        commands: [],
        userCommands: [],
        pluginCommands: [],
        capability: { userScopeAvailable: false, userScopeReason: "local_pi" },
      }),
    }),
    settingsSyncService: withFallback(base.settingsSyncService, {
      getFirstRunPromptState: async () => ({ handled: true }),
      markFirstRunPromptHandled: async () => {},
      detect: async () => ({
        agents: [],
        categories: [],
      }),
      importSelected: async () => ({
        imported: [],
        failed: [],
        workspaceRequiredCount: 0,
      }),
      getClaudeAgentsFileMigrationStatus: async () => ({
        state: "not-applicable",
      }),
      copyClaudeAgentsFileToZcodeAgentsFile: async () => ({
        copied: false,
      }),
    }),
  };
  return services;
}

export async function createSessionForComposer(bootstrap: ExekielxBootstrap) {
  return createGatewaySession({
    cwd: bootstrap.workspace,
    modelSelection: buildSelection(bootstrap),
  });
}
