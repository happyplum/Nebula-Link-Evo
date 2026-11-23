import Fastify, { LogController, type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { join } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadConfig as loadServiceConfig,
  type AiChatServiceConfig,
} from './config/service-config.js';
import { ConversationDatabase } from './db/ConversationDatabase.js';
import { AppService } from './services/app-service.js';
import { ConversationManager } from './conversation/manager.js';
import { ChatHandler } from './conversation/chat-handler.js';
import { ChatSessionController } from './services/chat-session-controller.js';
import { SessionEventHub } from './conversation/session-event-hub.js';
import { ToolRegistry } from './tools/registry.js';
import { ConversationJobQueue } from './services/conversation-job-queue.js';
import { StreamPersistWorker } from './services/stream-persist-worker.js';
import { runPreflight } from './services/provider/preflight.js';
import chatRoutes from './plugins/api/chat.js';
import aiServiceRoutes from './plugins/api/ai-service.js';
import debugAiRoutes from './plugins/api/debug-ai.js';
import agentTaskRoutes from './plugins/api/agent-tasks.js';
import { AgentTaskRepository } from './agent-tasks/repository.js';
import { AgentTaskModelExecutor } from './agent-tasks/executor.js';
import { AgentTaskService } from './agent-tasks/service.js';
import { isLoopbackHost } from './agent-tasks/capabilities.js';
import { SkillRuntime } from './skills/runtime.js';
import { loadConfigTemplate, withRequiredGateway } from './config/loader.js';
import { GatewayConfigStore } from './admin/config-store.js';
import { CredentialVault } from './admin/credential-vault.js';
import { GatewayUsageStore } from './admin/usage-store.js';
import { LocalAdminGuard } from './admin/local-admin-guard.js';
import { McpAdminService } from './admin/mcp-admin.js';
import { VersionedModelRuntime } from './admin/model-runtime.js';
import { adminRoutes } from './admin/routes.js';
import { mcpAdminRoutes } from './plugins/api/admin-mcp.js';
import { mapHarnessInfrastructure } from './harness/config-mapper.js';
import {
  createHarnessRuntime,
  installGatewayToolBridge,
  publicMcpToolName,
} from './harness/index.js';
import type { HarnessRuntime } from './harness/types.js';
import { HarnessProjectionStore } from './harness/projection-store.js';
import { HarnessDeletionService } from './harness/deletion-service.js';
import { HarnessRunScheduler } from './harness/run-scheduler.js';
import { ConnectivityGateService } from './services/connectivity-gate-service.js';
import { HarnessBackupService } from './harness/backup-service.js';
import { HarnessRetentionService } from './harness/retention-service.js';
import {
  requireProxyBrowserCapabilities,
  requireProxyMcpTools,
} from './services/proxy-capabilities.js';

export const SERVICE_VERSION = '0.1.0';

export interface BuildAppOptions {
  configPath?: string;
  dataDir?: string;
  serviceConfig?: AiChatServiceConfig;
  skipBackups?: boolean;
  skipPreflight?: boolean;
  trustedPluginLockPath?: string;
  harnessFactory?: typeof createHarnessRuntime;
}

/** Builds one fully isolated Fastify + Cordis Harness lifetime. */
export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const serviceConfig = options.serviceConfig ?? loadServiceConfig();
  if (!isLoopbackHost(serviceConfig.host)) {
    throw new Error('ai-chat-service must bind to a loopback host');
  }
  const dataDir = options.dataDir ?? join(process.cwd(), 'data', 'ai-chat-service');
  const conversationsPath = join(dataDir, 'conversations.sqlite');
  const agentTasksPath = join(dataDir, 'agent-tasks.sqlite');
  const app = Fastify({
    logger: { level: serviceConfig.logLevel },
    logController: new LogController({ disableRequestLogging: true }),
  });

  const database = new ConversationDatabase();
  const localAppService = new AppService();
  const sessionEventHub = new SessionEventHub();
  const connectivityGate = new ConnectivityGateService();
  let harness: HarnessRuntime | undefined;
  let modelRuntime: VersionedModelRuntime | undefined;
  let configStore: GatewayConfigStore | undefined;
  let usageStore: GatewayUsageStore | undefined;
  let mcpAdmin: McpAdminService | undefined;
  let conversationManager: ConversationManager | undefined;
  let chatHandler: ChatHandler | undefined;
  let deletionService: HarnessDeletionService | undefined;
  let persistWorker: StreamPersistWorker | undefined;
  let jobQueue: ConversationJobQueue | undefined;
  let toolRegistry: ToolRegistry | undefined;
  let agentTaskRepository: AgentTaskRepository | undefined;
  let agentTaskService: AgentTaskService | undefined;
  let runScheduler: HarnessRunScheduler | undefined;
  let retentionTimer: NodeJS.Timeout | undefined;
  let disposeGatewayToolBridge: (() => void) | undefined;
  let disposed = false;

  const disposeResources = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    jobQueue?.stopAccepting();
    if (retentionTimer) clearInterval(retentionTimer);
    sessionEventHub.close();
    if (agentTaskService) {
      await agentTaskService.close();
      agentTaskRepository = undefined;
    } else {
      agentTaskRepository?.close();
    }
    await chatHandler?.close();
    await jobQueue?.close();
    runScheduler?.close();
    await deletionService?.close();
    if (chatHandler) await chatHandler.recoverDurableProjections();
    await persistWorker?.shutdown();
    disposeGatewayToolBridge?.();
    await toolRegistry?.shutdownAll();
    await localAppService.shutdown();
    await harness?.dispose();
    await modelRuntime?.close();
    if (conversationManager) await conversationManager.close();
    else await database.close();
    mcpAdmin?.close();
    usageStore?.close();
    configStore?.close();
  };

  app.addHook('onClose', async () => disposeResources());

  try {
    await app.register(cors, {
      origin: serviceConfig.corsOrigins.includes('*') ? true : serviceConfig.corsOrigins,
      credentials: true,
    });

    const testMode = process.env.TEST_MODE === 'true' || process.env.NODE_ENV === 'test';
    if (!testMode) {
      await requireProxyBrowserCapabilities(serviceConfig.gatewayUrl);
    }
    database.initialize(conversationsPath);
    sessionEventHub.bindPersistence(database.getSessionEventsDAO());
    runScheduler = new HarnessRunScheduler(database.connection());
    const credentialVault = new CredentialVault(join(dataDir, 'credentials'));
    configStore = new GatewayConfigStore(dataDir, credentialVault);
    const readDeploymentTemplate = () => {
      const source = loadConfigTemplate(options.configPath);
      if (!source.config) throw new Error(source.errors.join(', '));
      return source.config;
    };
    await configStore.initialize(readDeploymentTemplate, options.configPath);
    const deployment = await configStore.resolveDeploymentConfig().catch(() => null);
    usageStore = new GatewayUsageStore(dataDir);
    modelRuntime = new VersionedModelRuntime({
      configStore,
      credentialVault,
      dataDir,
      usageStore,
      gatewayUrl: serviceConfig.gatewayUrl,
    });
    const models = modelRuntime;
    app.get('/health', async () => ({
      status: deployment ? 'ok' : 'degraded',
      service: 'ai-chat-service',
      version: SERVICE_VERSION,
    }));
    const guard = new LocalAdminGuard([
      ...serviceConfig.corsOrigins,
      'http://localhost:5173',
      'http://127.0.0.1:5173',
    ]);
    const store = configStore;
    await app.register(adminRoutes, {
      prefix: '/api/v1/admin',
      configStore,
      credentialVault,
      usageStore,
      runtime: models,
      appService: localAppService,
      guard,
      recoverDeployment: deployment
        ? undefined
        : () => store.recoverDeployment(readDeploymentTemplate),
    });
    if (!deployment) {
      app.log.warn('部署快照无法读取，已启动本机配置恢复入口');
      app.setNotFoundHandler((_request, reply) =>
        reply.status(503).send({ error: '请在本机管理首页恢复部署配置并重启服务' })
      );
      return app;
    }
    const harnessConfig = mapHarnessInfrastructure(
      withRequiredGateway(deployment, serviceConfig.gatewayUrl),
      { dataDir }
    );
    mcpAdmin = new McpAdminService(dataDir, credentialVault, {
      activeServerNames: harnessConfig.mcp.map((entry) => entry.serverName),
    });
    const managedMcp = mcpAdmin.approvedServers();
    const approvals = mcpAdmin;
    const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
    harness = await (options.harnessFactory ?? createHarnessRuntime)({
      ...harnessConfig,
      piAi: { providers: {} },
      modelRuntime: models,
      managedMcp,
      onManagedMcpStartupResult: (serverName, active) =>
        approvals.markStartupResult(serverName, active),
      trustedPlugins: {
        packageRoot,
        lockPath:
          options.trustedPluginLockPath ?? join(packageRoot, 'trusted-harness-plugins.lock.json'),
      },
    });
    requireProxyMcpTools(harness.transportToolNames());
    localAppService.setManagedRuntime(() => models.effectiveSnapshot());
    const bootSnapshot = models.effectiveSnapshot();
    if (bootSnapshot && !testMode && options.skipPreflight !== true) {
      const enabled = Object.entries(bootSnapshot.config.providers)
        .filter(([, provider]) => provider.enabled)
        .map(([id]) => id);
      await runPreflight(bootSnapshot.registry, enabled).catch(() => {
        app.log.warn('模型适配器预检失败，可在管理首页检查配置');
      });
    }
    localAppService.setHarnessMcpInventory(
      [...harnessConfig.mcp.map((server) => server.serverName), ...harness.managedMcpServerNames()],
      [...harness.transportToolNames(), ...harness.managedMcpToolNames()]
    );

    conversationManager = new ConversationManager(conversationsPath, database);

    const sessionController = new ChatSessionController(database);
    await sessionController.initialize();

    toolRegistry = new ToolRegistry();
    const { VisionAnalyzer, VisionSnapshotLoader } = await import('./vision/index.js');
    const { VisionToolProvider } = await import('./tools/providers/vision-tool-provider.js');
    toolRegistry.registerProvider(
      new VisionToolProvider(
        new VisionAnalyzer((revisionId) => models.resolveVisionModel(revisionId)),
        new VisionSnapshotLoader({
          gatewayUrl: serviceConfig.gatewayUrl,
          mcpClient: harness,
          attachments: harness.context.attachments,
        })
      )
    );
    await toolRegistry.initializeAll();
    const gatewayToolBridge = installGatewayToolBridge(harness.context, toolRegistry);
    disposeGatewayToolBridge = () => gatewayToolBridge.dispose();
    localAppService.setToolRegistry(toolRegistry);

    agentTaskRepository = new AgentTaskRepository(agentTasksPath);
    if (!testMode && options.skipBackups !== true) {
      const backup = new HarnessBackupService({
        dataDir,
        conversationDb: database.connection(),
        agentTaskDb: agentTaskRepository.connection(),
        managementDatabases: {
          'gateway-config.sqlite': configStore.connection(),
          'model-usage.sqlite': usageStore.connection(),
          'mcp-approvals.sqlite': mcpAdmin.connection(),
        },
        inventoryFiles: [
          join(packageRoot, 'harness-bom.json'),
          join(packageRoot, 'trusted-harness-plugins.lock.json'),
          join(packageRoot, '..', '..', 'pnpm-lock.yaml'),
        ],
      });
      const backupPath = await backup.createAndVerify();
      app.log.info({ backupPath }, 'Verified Harness backup published');
    }
    const retention = new HarnessRetentionService(agentTaskRepository, harness, {
      sessionRoot: harnessConfig.sessionRoot,
      attachmentRoot: harnessConfig.attachmentRoot,
    });
    const retainedTaskCount = await retention.initialize();
    if (retainedTaskCount > 0) {
      app.log.info({ retainedTaskCount }, 'Collected expired Harness Agent tasks');
    }
    retentionTimer = setInterval(() => {
      void retention
        .collectEligible()
        .catch((error) => app.log.error({ err: error }, 'Harness retention collection failed'));
    }, 60_000);
    retentionTimer.unref();
    const skillRuntime = new SkillRuntime(agentTaskRepository);
    const skillAvailableTools = new Set(toolRegistry.getAvailableTools().map((tool) => tool.name));
    if (
      harnessConfig.mcp.some((server) =>
        harness
          ?.transportToolNames()
          .includes(publicMcpToolName(server.serverName, 'browser-control.operation_execute'))
      )
    ) {
      skillAvailableTools.add('browser-control.operation_execute');
    }
    const skillCatalog = skillRuntime.loadFromDirectories(serviceConfig.skillDirectories, [
      ...skillAvailableTools,
    ]);
    const agentTaskExecutor = new AgentTaskModelExecutor({
      config: bootSnapshot?.config ?? null,
      modelRuntime: models,
      configStore,
      harness,
      toolRegistry,
      mcpClient: harness,
    });
    agentTaskService = new AgentTaskService(
      agentTaskRepository,
      agentTaskExecutor,
      app.log,
      skillRuntime,
      runScheduler,
      () => retention.admitNewRun(),
      configStore
    );
    const reconciledTaskCount = await agentTaskService.reconcileDurableHarness(harness);
    if (reconciledTaskCount > 0) {
      app.log.info({ reconciledTaskCount }, 'Reconciled durable Agent task results');
    }
    const recoveredTaskCount = agentTaskService.recoverUnfinished();
    if (recoveredTaskCount > 0) {
      app.log.warn({ recoveredTaskCount }, 'Recovered unfinished Agent tasks as interrupted');
    }

    const projection = new HarnessProjectionStore(
      database.connection(),
      database.getSessionEventsDAO()
    );
    chatHandler = new ChatHandler(
      conversationManager,
      bootSnapshot?.config ?? null,
      harness,
      projection,
      database.getSessionEventsDAO(),
      sessionEventHub,
      sessionController,
      runScheduler,
      () => retention.admitNewRun(),
      configStore,
      models
    );
    const recoveredProjectionCount = await chatHandler.recoverDurableProjections();
    if (recoveredProjectionCount > 0) {
      app.log.info({ recoveredProjectionCount }, 'Recovered durable Chat projections');
    }

    persistWorker = new StreamPersistWorker(conversationsPath);
    jobQueue = new ConversationJobQueue(sessionController, sessionEventHub, runScheduler, () =>
      retention.admitNewRun()
    );
    deletionService = new HarnessDeletionService(database.connection(), chatHandler, harness);
    const resumedDeletionCount = await deletionService.resumePending();
    if (resumedDeletionCount > 0) {
      app.log.warn({ resumedDeletionCount }, 'Resumed pending Harness deletion jobs');
    }

    app.decorate('conversationManager', conversationManager);
    app.decorate('chatHandler', chatHandler);
    app.decorate('jobQueue', jobQueue);
    app.decorate('deletionService', deletionService);
    app.decorate('conversationDatabase', database);
    app.decorate('appService', localAppService);
    app.decorate('chatSessionController', sessionController);
    app.decorate('sessionEventHub', sessionEventHub);
    app.decorate('connectivityGate', connectivityGate);
    app.decorate('harnessRuntime', harness);
    app.decorate('harnessRunScheduler', runScheduler);
    app.decorate('gatewayConfigStore', configStore);
    app.decorate('versionedModelRuntime', models);

    const aiRouteOptions = {
      harness,
      modelRuntime: models,
    };
    await app.register(aiServiceRoutes, { prefix: '/api/v1/ai', ...aiRouteOptions });
    const probeOptions = { configStore, runtime: models, usageStore };
    await app.register(chatRoutes, { prefix: '/api/v1/chat', ...probeOptions, credentialVault });
    await app.register(debugAiRoutes, { prefix: '/api/v1', ...probeOptions });
    await app.register(mcpAdminRoutes, {
      prefix: '/api/v1/admin/mcp',
      service: mcpAdmin,
      assertLocalAdmin: (request) =>
        request.method === 'GET' ? guard.assertRead(request) : guard.assertWrite(request),
    });
    await app.register(agentTaskRoutes, {
      prefix: '/api/v1',
      service: agentTaskService,
      serviceVersion: SERVICE_VERSION,
      localControlPlane: isLoopbackHost(serviceConfig.host),
      skillCatalog,
    });
    return app;
  } catch (error) {
    await disposeResources();
    throw error;
  }
}
