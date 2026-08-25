/**
 * Dark Kitchen Daemon
 *
 * Initialises all services and runs the control plane:
 *  - Config loading (.dark-kitchen/config.yaml)
 *  - SQLite runtime store
 *  - GitHub Issues / Linear / Jira tracker adapter
 *  - GitHub SCM adapter
 *  - acpx harness runtime
 *  - Git worktree workspace manager
 *  - Workflow engine with durable journals
 *  - Task scheduler / supervisor
 *  - PR lifecycle orchestrator
 *  - Intervention service
 *  - OpenClaw Gateway channel transport (optional)
 *  - MCP server (stdio)
 *  - Main daemon polling loop
 */

import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createEventId, createRunId } from '@dark-kitchen/core';
import { controlArgument, defineProcess, executeProcess } from '@dark-kitchen/process-execution';
import { SqliteRuntimeStore } from '@dark-kitchen/runtime-store-sqlite';
import {
  InterventionService,
  RunSupervisor,
  PrLifecycleOrchestrator,
  DaemonLoop,
  executeWorkflow,
  ADEBridge,
  SseDashboardAdapter,
  runIdForTask,
} from '@dark-kitchen/runtime';
import { ChannelGateway, UnifiedChannelTransport, interventionCode } from '@dark-kitchen/channels';
import type { UnifiedChannelConfig } from '@dark-kitchen/channels';
import { resolutionAck, routeFreeChatToPm } from './channel-fallback.js';
import { ConfigStore } from '@dark-kitchen/config';
import type { DarkKitchenConfig } from '@dark-kitchen/config';
import { createInterventionId, createTaskId } from '@dark-kitchen/core';
import { CapabilityService } from '@dark-kitchen/capabilities';
import {
  DurableVerificationService,
  parseVerificationRequirements,
  VerificationUnconfiguredError,
} from '@dark-kitchen/verification';

export interface DaemonOptions {
  readonly projectRoot: string;
  readonly dataDir?: string;
  readonly foreground?: boolean;
  readonly logFormat?: 'human' | 'json';
}

export interface DaemonState {
  readonly pid: number;
  readonly startedAt: string;
  readonly projectRoot: string;
  readonly databasePath: string;
}

export class DarkKitchenDaemon {
  private readonly options: DaemonOptions;
  private readonly dataDir: string;
  private store?: SqliteRuntimeStore;
  private config?: DarkKitchenConfig;
  private adeBridge?: ADEBridge;
  public dashboardPort?: number;
  private interventionService?: InterventionService;
  private channelGateway?: ChannelGateway;
  private daemonLoop?: DaemonLoop;
  private supervisor?: import('@dark-kitchen/runtime').RunSupervisor;
  private agentControls?: import('@dark-kitchen/runtime').AgentControlService;
  private tracker: import('@dark-kitchen/tracker').FullTrackerAdapter | undefined = undefined;
  private mcpHttpUrl?: string;
  private mcpHttpServer?: import('@dark-kitchen/mcp').McpHttpServer;
  private running = false;
  private readonly shutdownCallbacks: Array<() => void | Promise<void>> = [];
  private readonly runtimeAdapters = new Map<
    string,
    import('@dark-kitchen/harness').HarnessRuntime
  >();

  public constructor(options: DaemonOptions) {
    this.options = options;
    this.dataDir =
      options.dataDir ??
      process.env['DARK_KITCHEN_DATA_DIR'] ??
      join(options.projectRoot, '.dark-kitchen', 'runtime');
  }

  public async start(): Promise<void> {
    if (this.running) throw new Error('Daemon is already running');

    await mkdir(this.dataDir, { recursive: true });

    // Duplicate instance guard
    const lockPath = join(this.dataDir, 'daemon.lock');
    await this.acquireLock(lockPath);

    // 1. Load config
    try {
      const configStore = new ConfigStore({ projectRoot: this.options.projectRoot });
      this.config = await configStore.read();
    } catch {
      this.log(
        'warn',
        'No .dark-kitchen/config.yaml found — starting with empty config. Run `dk init` first.',
      );
    }

    // 2. SQLite runtime store
    const databasePath = join(this.dataDir, 'store.db');
    this.store = await SqliteRuntimeStore.open({ databasePath });

    // 3. Intervention service
    this.interventionService = new InterventionService(this.store);

    // Capability installers are deliberately separated from MCP. MCP can only
    // ask this service to plan, validate, or execute a previously approved
    // plan; it never receives direct process access.
    const capabilityService = new CapabilityService({
      statePath: join(this.dataDir, 'capabilities.json'),
      projectCapabilities: Object.fromEntries(
        (this.config?.capabilityProviders ?? [])
          .filter((provider) => provider.managed === false)
          .map((provider) => [
            provider.capability,
            {
              available:
                provider.capability === 'command.exec' ? provider.command !== undefined : true,
            },
          ]),
      ),
      approvalGateway: {
        requestApproval: async ({ planId, capabilityId, summary, details }) => {
          const intervention = await this.interventionService!.create({
            scope: 'task',
            targetId: createTaskId(`capability-plan:${planId}`),
            kind: 'approval',
            summary,
            details: `Plan ${planId} for ${capabilityId}\n${details}`,
            deduplicationKey: `capability-plan:${planId}`,
          });
          return intervention.id;
        },
        isApproved: async (approvalId, planId) => {
          const intervention = await this.interventionService!.get(
            createInterventionId(approvalId),
          );
          return (
            intervention?.status === 'resolved' &&
            intervention.kind === 'approval' &&
            intervention.details?.includes(`Plan ${planId}`) === true &&
            /Resolution \(approve(?:\s+by [^)]+)?\):/u.test(intervention.details)
          );
        },
      },
    });

    // 3b. ADE Bridge — start SSE dashboard on port 18800 (unless disabled)
    if (!process.env['DK_NO_DASHBOARD']) {
      const port = parseInt(process.env['DK_DASHBOARD_PORT'] ?? '18800', 10);
      this.adeBridge = new ADEBridge();
      const dashboard = new SseDashboardAdapter({ port });
      this.adeBridge.register(dashboard);
      try {
        await dashboard.start();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'EADDRINUSE') {
          throw new Error(
            `Dashboard port ${port} is already in use. Stop the other Dark Kitchen daemon or set DK_DASHBOARD_PORT.`,
          );
        }
        throw error;
      }
      this.dashboardPort = port;
    }

    // 4. Channel Gateway — unified-channel (Telegram, Discord, Slack, iMessage, WhatsApp)
    this.channelGateway = new ChannelGateway({ correlationStore: this.store });
    const configuredChannels = this.config?.channels ?? [];
    const ucChannels = configuredChannels
      .filter((ch) => ['telegram', 'discord', 'slack', 'imessage', 'whatsapp'].includes(ch.kind))
      .map((ch) => {
        const ucCfg: UnifiedChannelConfig = { kind: ch.kind as UnifiedChannelConfig['kind'] };
        if (ch.tokenEnv) Object.assign(ucCfg, { tokenEnv: ch.tokenEnv });
        if (ch.token2Env) Object.assign(ucCfg, { token2Env: ch.token2Env });
        if (ch.defaultTarget) Object.assign(ucCfg, { defaultTarget: ch.defaultTarget });
        if (ch.allowedSenderIds) {
          Object.assign(ucCfg, { allowedSenderIds: ch.allowedSenderIds });
        }
        if (ch.telegramMode) Object.assign(ucCfg, { telegramMode: ch.telegramMode });
        if (ch.url) Object.assign(ucCfg, { telegramWebhookUrl: ch.url });
        if (ch.webhookPort) Object.assign(ucCfg, { telegramWebhookPort: ch.webhookPort });
        if (ch.webhookPath) Object.assign(ucCfg, { telegramWebhookPath: ch.webhookPath });
        if (ch.webhookSecretEnv) {
          const secret = process.env[ch.webhookSecretEnv];
          if (secret) Object.assign(ucCfg, { telegramWebhookSecret: secret });
        }
        return ucCfg;
      });

    if (ucChannels.length > 0) {
      const transport = new UnifiedChannelTransport({ id: 'messaging', channels: ucChannels });
      this.channelGateway.addTransport(transport);

      this.channelGateway.onInterventionReply(async (interventionId, reply) => {
        const requestedAction = reply.actionValue ?? reply.body;
        const lower = requestedAction.trim().toLowerCase();
        const switchMatch = /^switch-harness(?::|\s)+([^\s]+)$/u.exec(lower);
        const action =
          lower === 'stop' || lower === 'cancel'
            ? 'stop'
            : lower === 'retry'
              ? 'retry'
              : lower === 'approve'
                ? 'approve'
                : switchMatch
                  ? 'switch-harness'
                  : 'free-text';

        const resolveInput: Parameters<NonNullable<typeof this.interventionService>['resolve']>[0] =
          { interventionId, action, answer: reply.body };
        if (reply.senderId) Object.assign(resolveInput, { resolvedBy: reply.senderId });

        let resolved:
          | Awaited<ReturnType<NonNullable<typeof this.interventionService>['resolve']>>
          | undefined;
        try {
          resolved = await this.interventionService?.resolve(resolveInput);
        } catch (err) {
          // Already resolved/dismissed (e.g. a spurious extra reply) — ignore.
          this.log('warn', `Could not resolve intervention ${interventionId}: ${String(err)}`);
        }

        try {
          if (resolved) {
            await this.applyInterventionResolution({
              scope: resolved.scope,
              targetId: resolved.targetId,
              kind: resolved.kind,
              ...(resolved.details ? { details: resolved.details } : {}),
              action,
              answer: switchMatch?.[1] ?? reply.body,
            });
            await this.channelGateway?.notify(
              {
                address: reply.address,
                body: resolutionAck(action, String(resolved.targetId)),
              },
              reply.transportId,
            );
          }
        } catch (error) {
          this.log(
            'warn',
            `Intervention ${interventionId} resolved but runtime control failed: ${String(error)}`,
          );
          if (resolved) {
            await this.interventionService?.create({
              scope: resolved.scope,
              targetId: resolved.targetId,
              kind: 'agent-failure',
              summary: `The requested ${action} control could not be applied: ${String(error)}`,
              deduplicationKey: `control-failed:${interventionId}:${action}`,
            });
          }
        }
      });

      // Free-form chat: messages that do not resolve to a pending
      // intervention are forwarded to the active PM session.
      this.channelGateway.onUnmatchedMessage(async (message, transportId) => {
        await routeFreeChatToPm({
          body: message.body,
          ...(message.senderId ? { senderId: message.senderId } : {}),
          ...(this.agentControls ? { agentControls: this.agentControls } : {}),
          notify: async (body) => {
            await this.channelGateway?.notify({ address: message.address, body }, transportId);
          },
          log: (level, msg) => this.log(level, msg),
        });
      });

      // Notify every configured channel when an intervention is created.
      this.interventionService.subscribe(async (event) => {
        if (event.type !== 'intervention.created') return;
        const intervention = await this.interventionService?.get(event.payload.interventionId);
        if (!intervention) return;
        for (const ch of configuredChannels) {
          await this.channelGateway?.notify({
            address: { channel: ch.kind, conversationId: ch.defaultTarget ?? '' },
            body: formatInterventionNotification(intervention),
            actions: interventionActions(intervention),
            interventionId: intervention.id,
          });
        }
      });

      // Replay notifications for interventions still open after a restart so
      // the human does not depend on the MCP to discover them.
      const openInterventions = (await this.interventionService.list()).filter(
        (intervention) => intervention.status === 'open' || intervention.status === 'acknowledged',
      );
      for (const intervention of openInterventions) {
        for (const ch of configuredChannels) {
          await this.channelGateway.notify(
            {
              address: { channel: ch.kind, conversationId: ch.defaultTarget ?? '' },
              body: formatInterventionNotification(intervention),
              actions: interventionActions(intervention),
              interventionId: intervention.id,
            },
            undefined,
            { replay: true },
          );
        }
      }
      if (openInterventions.length > 0) {
        this.log('info', `Replayed ${openInterventions.length} open intervention(s)`);
      }

      transport.start().catch((err: unknown) => {
        this.log('warn', `Channel transport start failed: ${String(err)}`);
      });
      this.log('info', `Channels: ${ucChannels.map((c) => c.kind).join(', ')}`);
    }

    // 5. Tracker adapter
    const trackerConfig = this.config?.trackers?.[0];
    let tracker: import('@dark-kitchen/tracker').FullTrackerAdapter | undefined;
    if (trackerConfig) {
      tracker = await this.buildTrackerAdapter(trackerConfig);
    }
    this.tracker = tracker;

    const trackerControls = tracker
      ? {
          getGraph: async (requestedProjectId: string) => {
            const tasks = await tracker.listTasks(
              requestedProjectId as import('@dark-kitchen/core').ProjectId,
            );
            const dependencies: import('@dark-kitchen/core').TaskDependency[] = [];
            for (const task of tasks) {
              dependencies.push(...(await tracker.listDependencies(task.id)));
            }
            return { projectId: requestedProjectId, tasks, dependencies };
          },
          listComments: async (taskId: string) => tracker.listComments(createTaskId(taskId)),
          setAutonomousApproval: async (taskId: string, approved: boolean) =>
            tracker.setAutonomousApproval(createTaskId(taskId), approved),
          // Label normalization (#19) is GitHub-specific today; other
          // trackers simply do not expose the capability.
          ...(typeof (tracker as { normalizeLabels?: unknown }).normalizeLabels === 'function'
            ? {
                normalizeLabels: async (taskId: string) =>
                  (
                    tracker as unknown as {
                      normalizeLabels: (
                        taskId: import('@dark-kitchen/core').TaskId,
                      ) => Promise<unknown>;
                    }
                  ).normalizeLabels(createTaskId(taskId)),
              }
            : {}),
        }
      : undefined;

    const verificationService = new DurableVerificationService({
      statePath: join(this.dataDir, 'verification.json'),
      profiles: this.config?.verificationProfiles ?? [],
      ...(tracker
        ? {
            getTaskDescription: async (taskId: import('@dark-kitchen/core').TaskId) =>
              (await tracker.getTaskById(taskId))?.description,
          }
        : {}),
    });

    // 5b. Control-plane services (supervisor + agent controls) are created
    //     here — BEFORE the MCP server — because the PM MCP tools (stop,
    //     restart, pause, instruct agents) need them. The harness adapters
    //     they operate on are registered lazily by the role resolver below.
    const projectId = `default-project` as import('@dark-kitchen/core').ProjectId;
    const supervisor = new RunSupervisor(
      {
        maxParallelTasks: this.config?.concurrency?.maxParallelTasks ?? 4,
        projectId,
        ...(this.config?.scheduler?.autoPromoteDependents !== undefined
          ? { autoPromoteDependents: this.config.scheduler.autoPromoteDependents }
          : {}),
      },
      async (taskId: import('@dark-kitchen/core').TaskId) => {
        // Deterministic run id — MUST match DaemonLoop.runTask so supervisor
        // bookkeeping, the durable store, and reconcileWithStore all agree on
        // one identity per task run (a placeholder id here would make every
        // active entry look like a ghost to store reconciliation).
        return createRunId(runIdForTask(taskId));
      },
      {
        promoteToReady: async (taskId: import('@dark-kitchen/core').TaskId) => {
          if (!tracker) return;
          await tracker.setAutonomousApproval(taskId, true);
          this.log('info', `Auto-promoted dependent task ${String(taskId)} to ready`);
        },
      },
    );
    this.supervisor = supervisor;

    const { DefaultAgentControlService } = await import('@dark-kitchen/runtime');
    this.agentControls = new DefaultAgentControlService({
      store: this.store,
      resolveRuntime: (runtimeId) =>
        [...this.runtimeAdapters.values()].find((runtime) => runtime.id === runtimeId),
      resolveProfile: (profileId) => {
        const profile = this.config?.harnessProfiles?.find(
          (candidate) => candidate.id === profileId,
        );
        const runtime = profile
          ? [...this.runtimeAdapters.values()].find((candidate) => candidate.kind === profile.kind)
          : undefined;
        if (!profile || !runtime) return undefined;
        return {
          profile: profile as import('@dark-kitchen/harness').HarnessProfile,
          runtime,
          ...(profile.managed && profile.model ? { model: profile.model } : {}),
          ...(profile.managed && profile.reasoning ? { reasoning: profile.reasoning } : {}),
        };
      },
      reportRuntimeFailure: async (failure) => {
        await this.interventionService?.create({
          scope: 'agent',
          targetId: failure.sessionId,
          kind: failure.kind,
          summary: failure.summary,
          deduplicationKey: `runtime-failure:${failure.sessionId}:${failure.kind}`,
        });
      },
    });

    // 5c. MCP server (Streamable HTTP) so coding agents can call `dk_ask_human`
    //     and the PM (chatgpt-pm) can manage tasks, runs, and agents through
    //     the control plane. Runs in-process so it can reach the intervention
    //     service, tracker, channels, supervisor, and agent controls.
    {
      const { startMcpHttpServer } = await import('@dark-kitchen/mcp');
      this.mcpHttpServer = await startMcpHttpServer(
        {
          interventionService: this.interventionService,
          ...(tracker ? { tracker } : {}),
          ...(this.config ? { config: this.config } : {}),
          configPath: join(this.options.projectRoot, '.dark-kitchen', 'config.yaml'),
          ...(this.store ? { store: this.store } : {}),
          ...(supervisor ? { supervisor } : {}),
          ...(this.agentControls ? { agentControls: this.agentControls } : {}),
          ...(this.agentControls ? { runtimeControls: this.agentControls } : {}),
          interventionResolutionControls: {
            apply: (input) => this.applyInterventionResolution(input),
          },
          ...(trackerControls ? { trackerControls } : {}),
          capabilities: capabilityService,
          verification: verificationService,
          runtimeEnv: {
            reload: async () => {
              const { reloadRuntimeEnv } = await import('./env-reload.js');
              return reloadRuntimeEnv(join(this.options.projectRoot, '.dark-kitchen', '.env'));
            },
          },
          processMetrics: () => ({
            pid: process.pid,
            uptimeSeconds: Math.round(process.uptime()),
            rssBytes: process.memoryUsage().rss,
            heapUsedBytes: process.memoryUsage().heapUsed,
            cpuUserMicros: process.cpuUsage().user,
            cpuSystemMicros: process.cpuUsage().system,
            activeRuns: supervisor.getActiveRuns().size,
            pausedTasks: supervisor.getPausedTasks().size,
          }),
        },
        {
          port: parseInt(process.env['DK_MCP_PORT'] ?? '18801', 10),
          ...(process.env['DK_MCP_HOST'] ? { host: process.env['DK_MCP_HOST'] } : {}),
          ...(process.env['DK_MCP_TOKEN'] ? { authToken: process.env['DK_MCP_TOKEN'] } : {}),
          ...(process.env['DK_MCP_ALLOWED_HOSTS']
            ? {
                allowedHosts: process.env['DK_MCP_ALLOWED_HOSTS']
                  .split(',')
                  .map((entry) => entry.trim())
                  .filter(Boolean),
              }
            : {}),
        },
      );
      this.mcpHttpUrl = this.mcpHttpServer.url;
      this.log('info', `MCP (agents + PM): ${this.mcpHttpUrl}`);
    }

    // 6. SCM adapter
    const scmConfig = this.config?.repositories?.[0];
    let scm: import('@dark-kitchen/scm').FullScmAdapter | undefined;
    if (scmConfig && scmConfig.kind === 'github') {
      scm = await this.buildScmAdapter(scmConfig);
    }

    // 7. Harness runtime (acpx)
    const harnessProfile = this.config?.harnessProfiles?.find((h) => h.managed === true);
    const roleResolver = await this.buildRoleResolver(harnessProfile);

    // 8. Workspace manager
    const { GitWorktreeManager } = await import('@dark-kitchen/workspace-manager');
    const worktreesBaseDir = join(this.dataDir, 'worktrees');
    const workspaceManager = new GitWorktreeManager({
      repositoryPath: this.options.projectRoot,
      worktreesBaseDir,
    });

    // 9/10. Workflow selection happens per normalized task below. Supervisor
    //       and agent controls are already available to MCP before execution.

    // 10. (Moved above — supervisor + agent controls are built before the MCP
    //     server so the PM control-plane tools can use them.)

    // 11. PR lifecycle orchestrator
    if (tracker && scm) {
      const lifecycleOrchestrator = new PrLifecycleOrchestrator(scm, tracker);
      const repoId =
        `github:${scmConfig?.owner}/${scmConfig?.repo}` as import('@dark-kitchen/core').RepositoryId;

      // The token is passed to git through the child environment by the
      // workflow executor. It never appears in a remote URL or argv.
      const scmToken = scmConfig?.tokenEnv ? (process.env[scmConfig.tokenEnv] ?? '') : '';

      // 12. Main daemon polling loop
      this.daemonLoop = new DaemonLoop(
        {
          pollIntervalMs: 30_000,
          projectId,
          repositoryId: repoId,
          targetBranch: scmConfig?.defaultBranch ?? 'main',
          requiredChecks: this.config?.mergePolicy?.requiredChecks ?? [],
          autoMerge:
            this.config?.mergePolicy !== undefined &&
            this.config?.mergePolicy?.requireApproval !== true,
          deleteHeadBranchAfterMerge: this.config?.mergePolicy?.deleteHeadBranchAfterMerge ?? true,
        },
        {
          supervisor,
          getTaskGraph: async () => {
            if (!tracker) return { tasks: [], dependencies: [] };
            const ref: import('@dark-kitchen/core').TrackerReference = {
              provider: trackerConfig?.kind ?? 'github-issues',
              id: `${trackerConfig?.owner ?? ''}/${trackerConfig?.repo ?? ''}`,
            };
            const project = await tracker.getProject(ref);
            const tasks = await tracker.listTasks(project.id);
            // Flatten dependencies from each task
            const deps: import('@dark-kitchen/core').TaskDependency[] = [];
            for (const task of tasks) {
              const taskDeps = await tracker.listDependencies(task.id);
              deps.push(...taskDeps);
            }
            return { tasks: [...tasks], dependencies: deps };
          },
          runWorkflowForTask: async (
            task: import('@dark-kitchen/core').Task,
            runId: import('@dark-kitchen/core').RunId,
          ) => {
            const priorRun = await this.store?.getRun(runId);
            const run = await this.recordRun(runId, task, 'running', priorRun);
            const workflowsPackage = await import('@dark-kitchen/workflows');
            try {
              const verificationRequirements = parseVerificationRequirements(
                task.description ?? '',
              );
              if (verificationRequirements.length > 1) {
                throw new Error(
                  'The built-in workflow currently accepts one Verification profile per task.',
                );
              }
              const verificationProfileId = verificationRequirements[0]?.profileId;
              const verificationProfile = this.config?.verificationProfiles?.find(
                (profile) => profile.id === verificationProfileId,
              );
              if (verificationProfileId && !verificationProfile) {
                throw new VerificationUnconfiguredError(
                  `Task requests verification profile "${verificationProfileId}" but it is not configured in .dark-kitchen/config.yaml (verificationProfiles). This is a terminal configuration error — fix the configuration instead of retrying.`,
                );
              }
              const capabilityStates: unknown[] = [];
              const requiredCapabilityIds = new Set([
                ...(verificationProfile?.requiredCapabilities ?? []),
                ...(verificationProfile?.tools ?? []),
              ]);
              for (const capabilityReference of requiredCapabilityIds) {
                const capability = await capabilityService.inspect({
                  capabilityId: capabilityReference,
                });
                capabilityStates.push(capability);
                if (capability.state !== 'available') {
                  throw new Error(
                    `Verification capability ${capability.capabilityId} is ${capability.state}: ${capability.message}`,
                  );
                }
              }
              const projectVerificationCommands = [...requiredCapabilityIds].flatMap(
                (capabilityId) => {
                  const provider = this.config?.capabilityProviders?.find(
                    (candidate) =>
                      candidate.managed === false &&
                      candidate.capability === capabilityId &&
                      candidate.command !== undefined,
                  );
                  return provider?.managed === false && provider.command ? [provider.command] : [];
                },
              );
              const selectedWorkflowConfig = workflowsPackage.selectWorkflowForTask(
                this.config?.workflows ?? [],
                {
                  id: String(task.id),
                  title: task.title,
                  ...(task.description ? { description: task.description } : {}),
                  ...(task.labels ? { labels: task.labels } : {}),
                  status: task.status,
                  verificationProfileIds: verificationRequirements.map(
                    (requirement) => requirement.profileId,
                  ),
                },
              );
              const loadedWorkflow = await this.loadWorkflow(selectedWorkflowConfig);
              let selectedWorkflow = loadedWorkflow.workflow;
              if (selectedWorkflowConfig?.builtin === 'design-frontend') {
                selectedWorkflow = workflowsPackage.createDesignFrontendWorkflow({
                  task: {
                    id: String(task.id),
                    title: task.title,
                    ...(task.description ? { description: task.description } : {}),
                  },
                  ...(verificationProfileId ? { verificationProfileId } : {}),
                  ...(verificationProfile?.retryPolicy
                    ? {
                        maxVerificationFixCycles: Math.max(
                          0,
                          verificationProfile.retryPolicy.maxAttempts - 1,
                        ),
                        verificationRetryDelayMs:
                          verificationProfile.retryPolicy.delaySeconds * 1000,
                      }
                    : {}),
                }) as never;
              } else if (selectedWorkflowConfig?.builtin === 'high-risk') {
                selectedWorkflow = workflowsPackage.createHighRiskWorkflow({
                  task: {
                    id: String(task.id),
                    title: task.title,
                    ...(task.description ? { description: task.description } : {}),
                  },
                  approvalGate: {
                    request: async (request) => {
                      const intervention = await this.interventionService!.create({
                        scope: 'task',
                        targetId: task.id,
                        kind:
                          request.kind === 'destructive-change-approval'
                            ? 'destructive-action'
                            : 'approval',
                        summary: request.summary,
                        details: [
                          `Workflow gate ${request.gateId}`,
                          request.details,
                          `Requested actions: ${request.requestedActions.join('; ')}`,
                        ].join('\n'),
                        deduplicationKey: `workflow-gate:${request.gateId}`,
                      });
                      if (
                        intervention.status === 'open' ||
                        intervention.status === 'acknowledged'
                      ) {
                        return { status: 'pending' as const, interventionId: intervention.id };
                      }
                      const details = intervention.details ?? '';
                      const approved = /Resolution \(approve(?:\s+by [^)]+)?\):/u.test(details);
                      const resolvedBy = /Resolution \([^)]*\sby ([^)]+)\):/u.exec(details)?.[1];
                      return approved
                        ? {
                            status: 'approved' as const,
                            interventionId: intervention.id,
                            ...(resolvedBy ? { resolvedBy } : {}),
                          }
                        : {
                            status: 'rejected' as const,
                            interventionId: intervention.id,
                            ...(resolvedBy ? { resolvedBy } : {}),
                            note: 'The human did not approve this high-risk workflow gate.',
                          };
                    },
                  },
                  ...(verificationProfileId ? { verificationProfileId } : {}),
                  ...(verificationProfile?.retryPolicy
                    ? {
                        maxVerificationFixCycles: Math.max(
                          0,
                          verificationProfile.retryPolicy.maxAttempts - 1,
                        ),
                        verificationRetryDelayMs:
                          verificationProfile.retryPolicy.delaySeconds * 1000,
                      }
                    : {}),
                }) as never;
              } else if (verificationProfileId && !loadedWorkflow.custom) {
                selectedWorkflow = workflowsPackage.createWorkflowWithVerification({
                  ...(verificationProfile?.retryPolicy
                    ? {
                        maxVerificationFixCycles: Math.max(
                          0,
                          verificationProfile.retryPolicy.maxAttempts - 1,
                        ),
                        verificationRetryDelayMs:
                          verificationProfile.retryPolicy.delaySeconds * 1000,
                      }
                    : {}),
                }) as never;
              }
              const output = await executeWorkflow(
                {
                  id: task.id,
                  title: task.title,
                  ...(task.description ? { description: task.description } : {}),
                },
                runId,
                {
                  databasePath: join(this.dataDir, 'store.db'),
                  worktreesBaseDir,
                  repositoryPath: this.options.projectRoot,
                  repositoryId: repoId,
                  targetBranch: scmConfig?.defaultBranch ?? 'main',
                  ...(scmToken ? { pushToken: scmToken } : {}),
                  ...(verificationProfileId ? { verificationProfileId } : {}),
                  ...(verificationProfile?.verifierRoleId
                    ? { verificationRoleId: verificationProfile.verifierRoleId }
                    : {}),
                  ...(verificationProfile
                    ? {
                        verificationBlocking: verificationProfile.blocking,
                        verificationResources: {
                          ...(verificationProfile.skills
                            ? { skills: verificationProfile.skills }
                            : {}),
                          ...(verificationProfile.mcpServers
                            ? { mcpServers: verificationProfile.mcpServers }
                            : {}),
                          ...(verificationProfile.tools
                            ? { tools: verificationProfile.tools }
                            : {}),
                        },
                        verificationEnvironment: {
                          ...(verificationProfile.environmentSetup
                            ? { setup: verificationProfile.environmentSetup }
                            : {}),
                          ...(verificationProfile.environmentHealthcheck
                            ? {
                                healthcheck: [
                                  ...verificationProfile.environmentHealthcheck,
                                  ...projectVerificationCommands,
                                ],
                              }
                            : projectVerificationCommands.length > 0
                              ? { healthcheck: projectVerificationCommands }
                              : {}),
                          ...(verificationProfile.environmentTeardown
                            ? { teardown: verificationProfile.environmentTeardown }
                            : {}),
                          ...(verificationProfile.timeoutSeconds
                            ? {
                                defaultCommandTimeoutMs: verificationProfile.timeoutSeconds * 1000,
                              }
                            : {}),
                        },
                        ...(verificationProfile.timeoutSeconds
                          ? { verificationTimeoutMs: verificationProfile.timeoutSeconds * 1000 }
                          : {}),
                      }
                    : {}),
                  ...(verificationProfile && verificationRequirements[0]
                    ? {
                        verificationContext: {
                          requirement: verificationRequirements[0],
                          profile: verificationProfile,
                          capabilityStates,
                        },
                      }
                    : {}),
                },
                {
                  workspaceManager,
                  roleResolver,
                  workflow: selectedWorkflow as never,
                },
              );
              for (const proof of output.verificationResults ?? []) {
                // Provenance gate (#18): a passing verdict without the
                // artifacts the task explicitly requested is not a pass. It
                // becomes blocked so the PR lifecycle cannot treat it as
                // validated ("real") evidence.
                const requiredEvidence = verificationRequirements[0]?.requestedEvidence ?? [];
                let proofStatus: 'passed' | 'failed' | 'blocked' = proof.status;
                // Conservative provenance (#18): a pass must be backed by at
                // least one artifact per requested evidence category. Zero or
                // partial evidence keeps the gate blocked.
                if (
                  proofStatus === 'passed' &&
                  requiredEvidence.length > 0 &&
                  proof.evidenceRefs.length < requiredEvidence.length
                ) {
                  proofStatus = 'blocked';
                }
                const verificationRun = await verificationService.request({
                  taskId: task.id,
                  profileId: proof.profileId,
                });
                const activeRun =
                  verificationRun.state === 'pending'
                    ? await verificationService.markRunning(verificationRun.id)
                    : verificationRun;
                if (activeRun.state === 'running') {
                  await verificationService.complete(activeRun.id, {
                    state:
                      proofStatus === 'passed'
                        ? 'passed'
                        : proofStatus === 'failed'
                          ? 'failed'
                          : 'blocked',
                    criterionResults: [
                      {
                        criterionName: 'workflow-verifier',
                        status:
                          proofStatus === 'passed'
                            ? 'pass'
                            : proofStatus === 'failed'
                              ? 'fail'
                              : 'blocked',
                        ...(proof.summary ? { message: proof.summary } : {}),
                        ...(proofStatus === 'blocked' && proof.status === 'passed'
                          ? {
                              message:
                                `Verifier passed with only ${proof.evidenceRefs.length} of ` +
                                `${requiredEvidence.length} requested evidence artifacts ` +
                                `(${requiredEvidence.join(', ')}). Provenance unproven.`,
                            }
                          : {}),
                        ...(proof.evidenceRefs.length > 0
                          ? {
                              evidence: proof.evidenceRefs.map((artifactRef, index) => ({
                                id: `${activeRun.id}-evidence-${String(index + 1)}`,
                                kind: 'artifact' as const,
                                name: `verification-evidence-${String(index + 1)}`,
                                artifactRef,
                                capturedAt: new Date().toISOString(),
                                ...(output.evidenceAttestations?.[artifactRef]
                                  ? { sha256: output.evidenceAttestations[artifactRef] }
                                  : {}),
                              })),
                            }
                          : {}),
                      },
                    ],
                  });
                }
              }
              await this.recordRun(runId, task, output.success ? 'completed' : 'failed', run);
              return output;
            } catch (err) {
              if (err instanceof workflowsPackage.WorkflowInterventionRequired) {
                await this.recordRun(runId, task, 'waiting', run);
                throw err;
              }
              await this.recordRun(runId, task, 'failed', run);
              throw err;
            }
          },
          lifecycleOrchestrator,
          interventionService: this.interventionService,
          store: this.store,
          releaseWorktree: async (taskId) => {
            const workspace = await workspaceManager.getPrimaryWorktree(taskId);
            if (!workspace) return;
            workspaceManager.markCompleted(workspace.id);
            await workspaceManager.releaseWorkspace(workspace.id);
          },
        },
      );

      const recovery = await this.daemonLoop.reconcile();
      if (recovery.resumed > 0 || recovery.paused > 0 || recovery.skipped > 0) {
        this.log('info', 'Recovered interrupted runs', recovery);
      }
      this.daemonLoop.start();

      // Stale-session watchdog (#4/#30): sessions whose harness died silently
      // stay `running` forever otherwise. The lease timeout is enforced by
      // DefaultAgentControlService; this interval only triggers reconciliation.
      const stalenessTimer = setInterval(() => {
        this.agentControls
          ?.reconcileStaleAgents()
          .then((result) => {
            if (result.stalled.length > 0) {
              this.log('warn', `Reconciled stale agent sessions`, {
                stalled: result.stalled.length,
              });
            }
          })
          .catch((err: unknown) => {
            this.log('warn', `Stale-agent reconciliation failed: ${String(err)}`);
          });
      }, 60_000);
      stalenessTimer.unref?.();
      this.shutdownCallbacks.push(() => clearInterval(stalenessTimer));
    }

    this.running = true;
    this.log('info', 'Daemon started', { pid: process.pid, dataDir: this.dataDir });

    // Graceful shutdown
    const shutdown = () => this.stop().catch(() => {});
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
    this.shutdownCallbacks.push(() => {
      process.off('SIGTERM', shutdown);
      process.off('SIGINT', shutdown);
    });

    await this.writeState(databasePath);
  }

  // ─── Run / session persistence helpers ────────────────────────────────────

  /**
   * Sync a task worktree with the base branch after a merge-conflict
   * intervention is resolved. A trivial merge is committed and pushed so the
   * restarted run goes straight through the PR lifecycle; a real conflict is
   * left in progress (markers intact) so the restarted workflow's agents
   * complete it with full repository context.
   */
  private async syncConflictedWorktree(taskId: import('@dark-kitchen/core').TaskId): Promise<void> {
    const slug = String(taskId)
      .replace(/[^a-zA-Z0-9-]/g, '-')
      .toLowerCase();
    const capped = slug.length <= 60 ? slug : `${slug.slice(0, 29)}-${slug.slice(-30)}`;
    const worktreePath = join(this.dataDir, 'worktrees', capped);
    const runGit = async (...args: string[]): Promise<number> => {
      const result = await executeProcess({
        definition: defineProcess({
          executable: 'git',
          args: args.map(controlArgument),
          label: 'conflict-sync',
        }),
        cwd: worktreePath,
      });
      return result.exitCode ?? -1;
    };
    try {
      if ((await runGit('fetch', 'origin', 'main')) !== 0) {
        this.log('warn', `Conflict sync: could not fetch origin/main for ${String(taskId)}`);
        return;
      }
      const mergeExit = await runGit('merge', 'origin/main');
      if (mergeExit === 0) {
        if ((await runGit('push', 'origin', 'HEAD')) === 0) {
          this.log('info', `Conflict sync: base merged and pushed for ${String(taskId)}`);
        } else {
          this.log('warn', `Conflict sync: base merged but push failed for ${String(taskId)}`);
        }
        return;
      }
      // Real conflict: keep the in-progress merge (markers intact) so the
      // restarted workflow resolves it with full context.
      this.log(
        'info',
        `Conflict sync: left an in-progress merge of origin/main in ${capped} for agent resolution`,
      );
    } catch (error) {
      this.log('warn', `Conflict sync failed for ${String(taskId)}: ${String(error)}`);
    } finally {
      await this.deleteTaskJournal(taskId);
    }
  }

  /**
   * Delete the task's durable workflow journal so the next run re-executes
   * agent steps instead of replaying results computed before the retry.
   */
  private async deleteTaskJournal(taskId: import('@dark-kitchen/core').TaskId): Promise<void> {
    const taskSlug = String(taskId)
      .replace(/[^a-zA-Z0-9-]/g, '-')
      .toLowerCase();
    const journalPath = join(this.dataDir, `store-journal-run-${taskSlug}.db`);
    await rm(journalPath, { force: true }).catch(() => {});
  }

  private async applyInterventionResolution(input: {
    readonly scope: 'task' | 'run' | 'agent';
    readonly targetId: string;
    readonly kind: string;
    readonly details?: string;
    readonly action: 'retry' | 'switch-harness' | 'approve' | 'stop' | 'free-text';
    readonly answer?: string;
  }): Promise<void> {
    if (input.scope === 'task') {
      // Capability-plan approvals are consumed by ensureManaged(planId,
      // approvalId). They are not scheduler tasks.
      if (input.targetId.startsWith('capability-plan:')) return;
      // A live askHuman call polls the durable intervention and continues with
      // the answer itself. Its synthetic task id must never be sent upstream.
      if (input.targetId.startsWith('manual-ask-')) return;
      const taskId = input.targetId as import('@dark-kitchen/core').TaskId;
      if (
        input.action === 'retry' ||
        input.action === 'free-text' ||
        (input.action === 'approve' && input.details?.includes('Workflow gate'))
      ) {
        // A resolved merge conflict gets a worktree/base-branch sync first so
        // the restarted run builds on top of latest main (and, when the human
        // provided guidance, agents see an in-progress merge to complete).
        if (input.kind === 'merge-conflict') {
          await this.syncConflictedWorktree(taskId);
        } else {
          // Any human-guided retry must re-execute agent steps against current
          // reality rather than replay stale completed steps from the journal.
          await this.deleteTaskJournal(taskId);
        }
        this.supervisor?.retryTask(taskId);
        await this.tracker?.updateTask(taskId, { status: 'ready' });
      } else if (input.action === 'stop') {
        this.supervisor?.stopTask(taskId);
        await this.tracker?.setBlocked(taskId);
      }
      return;
    }

    if (!this.agentControls) {
      throw new Error('Agent control service is unavailable.');
    }
    if (input.scope === 'agent') {
      const sessionId = input.targetId as import('@dark-kitchen/core').AgentSessionId;
      if (input.action === 'retry') {
        await this.agentControls.retrySession(sessionId);
      } else if (input.action === 'stop') {
        await this.agentControls.stopSession(sessionId);
      } else if (input.action === 'switch-harness') {
        const profileId = input.answer?.replace(/^switch-harness(?::|\s)+/iu, '').trim();
        if (!profileId) throw new Error('switch-harness requires a harness profile ID.');
        await this.agentControls.switchAgentProfile(sessionId, profileId);
      } else if (input.answer?.trim()) {
        await this.agentControls.sendInstruction(sessionId, input.answer.trim());
      }
      return;
    }

    if (input.action === 'retry') {
      await this.agentControls.retryRun(input.targetId);
    } else if (input.action === 'stop') {
      await this.agentControls.pauseRun(input.targetId);
    } else if (input.action === 'approve' || input.action === 'free-text') {
      await this.agentControls.resumeRun(input.targetId);
    }
  }

  private async markRunningRunsInterrupted(): Promise<void> {
    if (!this.store) return;
    const runs = await this.store.listRuns().catch(() => []);
    const now = new Date().toISOString();
    for (const run of runs) {
      if (run.state === 'running' || run.state === 'starting' || run.state === 'queued') {
        await this.store.saveRun({ ...run, state: 'interrupted', updatedAt: now }).catch(() => {});
      }
    }
  }

  private async recordRun(
    runId: import('@dark-kitchen/core').RunId,
    task: import('@dark-kitchen/core').Task,
    state: import('@dark-kitchen/core').RunState,
    prior?: import('@dark-kitchen/core').Run,
  ): Promise<import('@dark-kitchen/core').Run> {
    const now = new Date().toISOString();
    const runBase = {
      id: runId,
      projectId: `default-project` as import('@dark-kitchen/core').ProjectId,
      taskId: task.id,
      state,
      executionNodeIds: prior?.executionNodeIds ?? [],
      createdAt: prior?.createdAt ?? now,
      updatedAt: now,
    };
    const run: import('@dark-kitchen/core').Run = {
      ...runBase,
      ...(prior?.workspaceId ? { workspaceId: prior.workspaceId } : {}),
      ...(state === 'completed' || state === 'failed' ? { completedAt: now } : {}),
    };
    await this.store?.saveRun(run).catch(() => {});
    this.log('info', `Run ${runId} → ${state}`);

    if (state === 'running') {
      const workflowRunId =
        `workflow-run-${task.id}-${Date.now()}` as import('@dark-kitchen/core').WorkflowRunId;
      const graphId = `task-graph-${task.id}` as import('@dark-kitchen/core').TaskGraphId;
      await this.store
        ?.saveWorkflowRun({
          id: workflowRunId,
          projectId: `default-project` as import('@dark-kitchen/core').ProjectId,
          taskGraphId: graphId,
          state: 'running',
          runIds: [runId],
          createdAt: now,
          updatedAt: now,
        })
        .catch(() => {});
    }
    return run;
  }

  private async updateSessionState(
    sessionId: import('@dark-kitchen/core').AgentSessionId,
    state: import('@dark-kitchen/core').AgentSessionState,
  ): Promise<void> {
    const existing = await this.store?.getAgentSession(sessionId);
    if (!existing) return;
    const now = new Date().toISOString();
    await this.store
      ?.saveAgentSession({
        ...existing,
        state,
        updatedAt: now,
        ...(state === 'completed' || state === 'failed' || state === 'stopped'
          ? { completedAt: now }
          : {}),
      })
      .catch(() => {});
  }

  public async stop(): Promise<void> {
    if (!this.running) return;
    this.log('info', 'Daemon shutting down gracefully');
    this.running = false;

    this.daemonLoop?.stop();
    await this.daemonLoop?.settle();
    this.channelGateway?.destroy();
    await this.adeBridge?.destroy();
    await this.mcpHttpServer?.close();
    await this.markRunningRunsInterrupted();
    this.store?.close();

    for (const cb of this.shutdownCallbacks) await cb();
    this.shutdownCallbacks.length = 0;

    const lockPath = join(this.dataDir, 'daemon.lock');
    await rm(lockPath, { force: true }).catch(() => {});
    await rm(join(this.dataDir, 'daemon.state.json'), { force: true }).catch(() => {});

    this.log('info', 'Daemon stopped');
  }

  public isRunning(): boolean {
    return this.running;
  }

  public getStore(): SqliteRuntimeStore | undefined {
    return this.store;
  }
  public getInterventionService(): InterventionService | undefined {
    return this.interventionService;
  }
  public getChannelGateway(): ChannelGateway | undefined {
    return this.channelGateway;
  }

  private recordSessionFinalized(
    sessionId: import('@dark-kitchen/core').AgentSessionId,
    input: {
      readonly taskId?: string;
      readonly runId?: string;
    },
    finalState: 'completed' | 'failed' | 'stopped',
  ): void {
    void this.store
      ?.appendEvent({
        id: createEventId(`evt-${randomUUID()}`),
        type: 'agent-session.transcript',
        occurredAt: new Date().toISOString(),
        payload: {
          agentSessionId: sessionId,
          ...(input.taskId ? { taskId: input.taskId as import('@dark-kitchen/core').TaskId } : {}),
          ...(input.runId ? { runId: input.runId as import('@dark-kitchen/core').RunId } : {}),
          state: finalState,
          kind: 'session-finalized',
        },
      })
      .catch(() => {});
  }

  // ─── Private builders ──────────────────────────────────────────────────────

  /**
   * Load the workflow to execute. Uses `workflows[0].file` from config when
   * present (a `.ts`/`.js` module exporting a workflow function as `default`,
   * `workflow`, or `defaultWorkflow`), otherwise the built-in default.
   */
  private async loadWorkflow(
    workflowConfig?: NonNullable<DarkKitchenConfig['workflows']>[number],
  ): Promise<{
    readonly workflow: import('@dark-kitchen/workflow-engine').WorkflowFn<never>;
    readonly custom: boolean;
  }> {
    const { defaultWorkflow } = await import('@dark-kitchen/workflows');

    if (workflowConfig?.builtin === 'default') {
      return { workflow: defaultWorkflow as never, custom: false };
    }
    const workflowFile = workflowConfig?.file;
    if (!workflowFile) return { workflow: defaultWorkflow as never, custom: false };

    const workflowRoot = resolve(this.options.projectRoot, '.dark-kitchen', 'workflows');
    const filePath = resolve(this.options.projectRoot, workflowFile);
    if (filePath !== workflowRoot && !filePath.startsWith(`${workflowRoot}${sep}`)) {
      throw new Error(`Workflow file must stay inside ${workflowRoot}: ${workflowFile}`);
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let mod: any;
      if (filePath.endsWith('.ts') || filePath.endsWith('.mts') || filePath.endsWith('.cts')) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { createJiti } = (await import('jiti')) as any;
        const jiti = createJiti(import.meta.url);
        mod = await jiti.import(filePath);
      } else {
        mod = await import(pathToFileURL(filePath).href);
      }
      const fn = mod?.default ?? mod?.workflow ?? mod?.defaultWorkflow;
      if (typeof fn === 'function') {
        this.log('info', `Workflow: ${workflowFile}`);
        return { workflow: fn as never, custom: true };
      }
      throw new Error(`Workflow file ${workflowFile} does not export a workflow function`);
    } catch (err) {
      throw new Error(`Failed to load configured workflow ${workflowFile}`, { cause: err });
    }
  }

  private async buildTrackerAdapter(
    trackerConfig: NonNullable<DarkKitchenConfig['trackers']>[number],
  ): Promise<import('@dark-kitchen/tracker').FullTrackerAdapter> {
    const token = trackerConfig.tokenEnv ? (process.env[trackerConfig.tokenEnv] ?? '') : '';

    if (trackerConfig.kind === 'github-issues') {
      const { GitHubIssuesAdapter } = await import('@dark-kitchen/tracker');
      return new GitHubIssuesAdapter({
        owner: trackerConfig.owner ?? '',
        repo: trackerConfig.repo ?? '',
        token,
      });
    }
    if (trackerConfig.kind === 'linear') {
      const { LinearTrackerAdapter } = await import('@dark-kitchen/tracker');
      const linearConfig: import('@dark-kitchen/tracker').LinearAdapterConfig = { apiKey: token };
      if (trackerConfig.workspace)
        Object.assign(linearConfig, { teamKey: trackerConfig.workspace });
      return new LinearTrackerAdapter(linearConfig);
    }
    if (trackerConfig.kind === 'jira') {
      const { JiraTrackerAdapter } = await import('@dark-kitchen/tracker');
      return new JiraTrackerAdapter({
        baseUrl: trackerConfig.project ?? '',
        token,
        email: process.env['JIRA_EMAIL'] ?? '',
        projectKey: trackerConfig.project ?? '',
      });
    }
    throw new Error(`Unsupported tracker kind: ${(trackerConfig as { kind: string }).kind}`);
  }

  private async buildScmAdapter(
    scmConfig: NonNullable<DarkKitchenConfig['repositories']>[number],
  ): Promise<import('@dark-kitchen/scm').FullScmAdapter> {
    const token = scmConfig.tokenEnv ? (process.env[scmConfig.tokenEnv] ?? '') : '';
    const { GitHubScmAdapter } = await import('@dark-kitchen/scm');
    return new GitHubScmAdapter({ owner: scmConfig.owner, repo: scmConfig.repo, token });
  }

  private async buildRoleResolver(
    _harnessProfile: NonNullable<DarkKitchenConfig['harnessProfiles']>[number] | undefined,
  ): Promise<import('@dark-kitchen/workflow-engine').RoleResolver> {
    void _harnessProfile;
    const { AcpxRuntimeAdapter, RoleRouter, UnsupportedCapabilityError, FailoverHarnessRuntime } =
      await import('@dark-kitchen/harness');

    const allProfiles = this.config?.harnessProfiles ?? [];
    const allRoles = this.config?.roles ?? [];
    const allVerificationProfiles = this.config?.verificationProfiles ?? [];

    // Always inject Dark Kitchen's own MCP server so agents can call
    // `dk_ask_human` (and other control-plane tools).
    const daemonMcpServers = this.mcpHttpUrl
      ? [
          {
            name: 'dark-kitchen',
            url: this.mcpHttpUrl,
            type: 'http' as const,
            always: true,
          },
        ]
      : [];

    const runtimes: import('@dark-kitchen/harness').HarnessRuntime[] = [];
    for (const kind of new Set(allProfiles.map((profile) => profile.kind))) {
      const profilesForKind = allProfiles.filter((profile) => profile.kind === kind);
      let runtime: import('@dark-kitchen/harness').HarnessRuntime;
      if (kind === 'deepseek-harness') {
        if (profilesForKind.some((profile) => profile.managed)) {
          throw new Error(
            'deepseek-harness must use a user-managed profile; Dark Kitchen preserves DSH_HOME, plugins, credentials, and profile configuration.',
          );
        }
        // A literal first-party import is intentional: it is bundled into the
        // public CLI. Arbitrary third-party plugins still go through the
        // explicit allowlist loader in @dark-kitchen/harness.
        const { harnessPlugin } = await import('@dark-kitchen/harness-deepseek');
        runtime = harnessPlugin.create({
          id: 'deepseek-harness',
          kind: 'deepseek-harness',
          executable: process.env['DSH_EXECUTABLE'] ?? 'dsh',
        });
      } else {
        const configuredMcpServers = profilesForKind.flatMap((profile) =>
          profile.managed ? (profile.mcpServers ?? []) : [],
        );
        for (const role of allRoles) {
          if (profilesForKind.some((profile) => profile.id === role.harnessProfileId)) {
            configuredMcpServers.push(...(role.overrides?.mcpServers ?? []));
          }
        }
        for (const verificationProfile of allVerificationProfiles) {
          const verifierRoleId = verificationProfile.verifierRoleId ?? 'verifier';
          const verifierRole = allRoles.find((role) => role.id === verifierRoleId);
          const verifierHarnessProfile = profilesForKind.find(
            (profile) => profile.id === verifierRole?.harnessProfileId,
          );
          if (verifierHarnessProfile?.managed) {
            configuredMcpServers.push(...(verificationProfile.mcpServers ?? []));
          }
        }
        const uniqueMcpServers = [...new Set(configuredMcpServers)].map((url, index) => ({
          name: `configured-${String(index + 1)}`,
          url,
          type: 'http' as const,
        }));
        runtime = new AcpxRuntimeAdapter({
          id: `acpx:${kind}`,
          agent: kind,
          sessionStoreDir: join(this.dataDir, 'acpx-sessions'),
          permissionMode: 'auto',
          mcpServers: [...daemonMcpServers, ...uniqueMcpServers],
        });
      }
      runtimes.push(runtime);
      this.runtimeAdapters.set(kind, runtime);
    }

    const roleDefinitions = allRoles.map((role) => {
      const definition: import('@dark-kitchen/harness').RoleDefinition = {
        roleId: role.id,
        profileId: role.harnessProfileId,
      };
      if (role.overrides?.model) Object.assign(definition, { modelOverride: role.overrides.model });
      if (role.overrides?.reasoning) {
        Object.assign(definition, { reasoningOverride: role.overrides.reasoning });
      }
      if (role.overrides?.instructions) {
        Object.assign(definition, { instructionsOverride: role.overrides.instructions });
      }
      if (role.overrides?.skills) {
        Object.assign(definition, { skillsOverride: role.overrides.skills });
      }
      if (role.overrides?.mcpServers) {
        Object.assign(definition, { mcpServersOverride: role.overrides.mcpServers });
      }
      if (role.overrides?.plugins) {
        Object.assign(definition, { pluginsOverride: role.overrides.plugins });
      }
      return definition;
    });
    const router = new RoleRouter({
      roles: roleDefinitions,
      profiles: allProfiles as readonly import('@dark-kitchen/harness').HarnessProfile[],
      runtimes,
    });
    const routingErrors = router.validateAll();
    for (const verificationProfile of allVerificationProfiles) {
      try {
        const verifier = router.resolve(verificationProfile.verifierRoleId ?? 'verifier');
        if (
          (verificationProfile.skills?.length ?? 0) > 0 &&
          !verifier.runtime.capabilities.supported.has('skills.custom')
        ) {
          throw new UnsupportedCapabilityError('skills.custom', verifier.runtime.id);
        }
        if (
          (verificationProfile.mcpServers?.length ?? 0) > 0 &&
          !verifier.runtime.capabilities.supported.has('skills.mcp')
        ) {
          throw new UnsupportedCapabilityError('skills.mcp', verifier.runtime.id);
        }
      } catch (error) {
        routingErrors.push(
          `Verification profile "${verificationProfile.id}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (routingErrors.length > 0) {
      throw new Error(`Invalid harness routing:\n- ${routingErrors.join('\n- ')}`);
    }

    // Resolver: semantic workflows never inspect model/provider identifiers.
    // Missing roles and unsupported overrides fail before starting an agent.
    return (role: string) => {
      const resolved = router.resolve(role);
      return async (
        input: {
          prompt: string;
          context?: Record<string, unknown>;
          workspacePath?: string;
          runId?: string;
          taskId?: string;
          callKey?: string;
          resumeCheckpoint?: unknown;
          onCheckpoint?: (checkpoint: unknown) => void | Promise<void>;
          runtimeResources?: {
            skills?: readonly string[];
            mcpServers?: readonly string[];
            tools?: readonly string[];
          };
        },
        signal: AbortSignal,
      ) => {
        if (signal.aborted) throw new Error('cancelled');
        const managedProfile = resolved.profile.managed ? resolved.profile : undefined;
        const instructions = resolved.instructionsOverride ?? managedProfile?.instructions;
        const model = resolved.modelOverride ?? managedProfile?.model;
        const reasoning = resolved.reasoningOverride ?? managedProfile?.reasoning;
        const runtime = this.buildFailoverRuntime(
          resolved.roleId,
          resolved,
          model,
          FailoverHarnessRuntime,
        );
        const resources = {
          skills: [
            ...new Set([
              ...(resolved.skillsOverride ?? managedProfile?.skills ?? []),
              ...(input.runtimeResources?.skills ?? []),
            ]),
          ],
          mcpServers: [
            ...new Set([
              ...(resolved.mcpServersOverride ?? managedProfile?.mcpServers ?? []),
              ...(input.runtimeResources?.mcpServers ?? []),
            ]),
          ],
          tools: [...new Set(input.runtimeResources?.tools ?? [])],
        };
        if (
          resolved.profile.managed === false &&
          (resources.skills.length > 0 || resources.mcpServers.length > 0)
        ) {
          throw new Error(
            `Role "${role}" uses user-managed harness profile "${resolved.profile.id}"; ` +
              'verification skills/MCP must be configured in that harness rather than injected by Dark Kitchen.',
          );
        }
        if (
          resources.skills.length > 0 &&
          !resolved.runtime.capabilities.supported.has('skills.custom')
        ) {
          throw new UnsupportedCapabilityError('skills.custom', resolved.runtime.id);
        }
        if (
          resources.mcpServers.length > 0 &&
          !resolved.runtime.capabilities.supported.has('skills.mcp')
        ) {
          throw new UnsupportedCapabilityError('skills.mcp', resolved.runtime.id);
        }
        const sessionInput: import('@dark-kitchen/harness').StartSessionInput = {
          runId: (input.runId ?? 'daemon-run') as import('@dark-kitchen/core').RunId,
          taskId: (input.taskId ?? role) as import('@dark-kitchen/core').TaskId,
          workspaceId: (input.workspacePath ??
            process.cwd()) as import('@dark-kitchen/core').WorkspaceId,
          profile: resolved.profile,
          prompt: [
            input.prompt,
            input.context ? `Context: ${JSON.stringify(input.context)}` : undefined,
          ]
            .filter(Boolean)
            .join('\n\n'),
          ...(model ? { model } : {}),
          ...(reasoning ? { reasoning } : {}),
          resources,
        };
        if (instructions) Object.assign(sessionInput, { instructions });

        // Reattach an interrupted persistent session when the journal offered
        // a checkpoint; otherwise start fresh. Subscribe to the *returned*
        // session id (the adapter generates its own id internally).
        const restoredSession =
          input.resumeCheckpoint !== undefined && runtime.restoreSession
            ? await runtime.restoreSession(input.resumeCheckpoint)
            : undefined;
        const session = restoredSession ?? (await runtime.startSession(sessionInput));

        // Persist a restart-safe checkpoint so a later resume can reattach.
        if (input.callKey && input.onCheckpoint && runtime.checkpointSession) {
          await input.onCheckpoint(runtime.checkpointSession(session.id));
        }

        // Persist the session record so the PM control plane can list it.
        const sessionId = session.id as import('@dark-kitchen/core').AgentSessionId;
        const execTaskId = (input.taskId ?? role) as import('@dark-kitchen/core').TaskId;
        const executionNodeId =
          `exec-node-${input.runId ?? 'daemon-run'}-${execTaskId}` as import('@dark-kitchen/core').ExecutionNodeId;
        const sessionRecord: import('@dark-kitchen/core').AgentSession = {
          id: sessionId,
          runId: (input.runId ?? 'daemon-run') as import('@dark-kitchen/core').RunId,
          taskId: execTaskId,
          executionNodeId,
          workspaceId: (input.workspacePath ??
            process.cwd()) as import('@dark-kitchen/core').WorkspaceId,
          state: 'running',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        if (!this.agentControls) {
          await runtime.stopSession(sessionId).catch(() => undefined);
          throw new Error('Agent control service is unavailable; refusing an untracked session.');
        }
        try {
          await this.agentControls.registerSession({
            session: sessionRecord,
            runtime,
            profile: resolved.profile,
            initialPrompt: sessionInput.prompt,
            roleId: role,
            ...(model ? { model } : {}),
            ...(reasoning ? { reasoning } : {}),
          });
        } catch (error) {
          await runtime.stopSession(sessionId).catch(() => undefined);
          throw error;
        }

        // A restored session does not auto-send a turn; re-issue the augmented
        // prompt so the same session continues from its preserved context.
        if (restoredSession) {
          await runtime.sendPrompt(session.id as never, sessionInput.prompt);
        }

        return new Promise<string>((resolvePromise, reject) => {
          let settled = false;
          const settle = (fn: () => void): void => {
            if (settled) return;
            settled = true;
            fn();
          };

          runtime.subscribe(
            session.id as never,
            (event: { state: string; output?: string; error?: unknown }) => {
              // Persist a durable transcript entry so PM clients can explain
              // what an agent did without terminal access. Best-effort. The
              // kind field distinguishes streamed output from turn completion
              // and errors (#10/#11).
              if (event.output !== undefined || event.error !== undefined) {
                void this.store
                  ?.appendEvent({
                    id: createEventId(`evt-${randomUUID()}`),
                    type: 'agent-session.transcript',
                    occurredAt: new Date().toISOString(),
                    payload: {
                      agentSessionId: sessionId,
                      ...(input.taskId
                        ? { taskId: input.taskId as import('@dark-kitchen/core').TaskId }
                        : {}),
                      ...(input.runId
                        ? { runId: input.runId as import('@dark-kitchen/core').RunId }
                        : {}),
                      state: event.state,
                      ...(event.error !== undefined
                        ? { kind: 'error' as const }
                        : event.state === 'completed'
                          ? { kind: 'turn-completed' as const }
                          : { kind: 'output' as const }),
                      ...(event.output !== undefined
                        ? { output: event.output.slice(0, 16_000) }
                        : {}),
                      ...(event.error !== undefined
                        ? { error: String(event.error).slice(0, 4_000) }
                        : {}),
                    },
                  })
                  .catch(() => {});
              }
              if (event.state === 'completed') {
                this.recordSessionFinalized(sessionId, input, 'completed');
                void this.updateSessionState(sessionId, 'completed');
                settle(() => resolvePromise(event.output ?? ''));
              }
              if (event.state === 'failed') {
                this.recordSessionFinalized(sessionId, input, 'failed');
                void this.updateSessionState(sessionId, 'failed');
                settle(() =>
                  reject(
                    (event.error as Error | undefined) ??
                      new Error(`${resolved.profile.kind} failed`),
                  ),
                );
              }
              if (event.state === 'cancelled') {
                this.recordSessionFinalized(sessionId, input, 'stopped');
                void this.updateSessionState(sessionId, 'stopped');
                settle(() => reject(new Error('cancelled')));
              }
            },
          );

          signal.addEventListener(
            'abort',
            () => {
              runtime.cancelSession(session.id as never).catch(() => {});
              settle(() => reject(new Error('cancelled')));
            },
            { once: true },
          );
        });
      };
    };
  }

  /**
   * Wrap the role's runtime in a quota-aware failover chain:
   * [primary profile/model, ...profile fallbackModels, ...role fallbacks].
   * Returns the raw runtime when no fallback is configured.
   */
  private buildFailoverRuntime(
    roleId: string,
    resolved: import('@dark-kitchen/harness').ResolvedRole,
    primaryModel: string | undefined,
    failoverFactory: typeof import('@dark-kitchen/harness').FailoverHarnessRuntime,
  ): import('@dark-kitchen/harness').HarnessRuntime {
    const candidates: import('@dark-kitchen/harness').FailoverCandidate[] = [
      {
        profile: resolved.profile,
        runtime: resolved.runtime,
        ...(primaryModel !== undefined ? { model: primaryModel } : {}),
      },
    ];
    if (resolved.profile.managed) {
      for (const fallbackModel of resolved.profile.fallbackModels ?? []) {
        if (fallbackModel === primaryModel) continue;
        candidates.push({
          profile: resolved.profile,
          model: fallbackModel,
          runtime: resolved.runtime,
        });
      }
    }
    const role = (this.config?.roles ?? []).find((entry) => entry.id === roleId);
    for (const profileId of role?.fallbacks ?? []) {
      if (profileId === resolved.profile.id) continue;
      const fallbackProfile = (this.config?.harnessProfiles ?? []).find(
        (entry) => entry.id === profileId,
      );
      if (!fallbackProfile) continue;
      const runtime = this.runtimeAdapters.get(fallbackProfile.kind);
      if (!runtime) continue;
      const model = fallbackProfile.managed ? fallbackProfile.model : undefined;
      candidates.push({
        profile: fallbackProfile as import('@dark-kitchen/harness').HarnessProfile,
        runtime,
        ...(model !== undefined ? { model } : {}),
      });
    }
    if (candidates.length === 1) return resolved.runtime;
    return new failoverFactory({
      id: `failover:${roleId}`,
      candidates,
      onSwitch: (event) => {
        const from = `${event.fromProfileId}${event.fromModel ? `@${event.fromModel}` : ''}`;
        const to = `${event.toProfileId}${event.toModel ? `@${event.toModel}` : ''}`;
        this.log('warn', `Quota failover [${roleId}]: ${from} → ${to} (${event.reason})`);
      },
    });
  }

  // ─── Utilities ─────────────────────────────────────────────────────────────

  private async acquireLock(lockPath: string): Promise<void> {
    try {
      const existing = await readFile(lockPath, 'utf8');
      const lockData = JSON.parse(existing) as { pid: number };
      try {
        process.kill(lockData.pid, 0);
        throw new Error(
          `Another Dark Kitchen daemon is already running (pid ${lockData.pid}). ` +
            `Stop it first with 'dk stop'.`,
        );
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ESRCH') {
          // Stale lock
        } else {
          throw e;
        }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    await writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      'utf8',
    );
  }

  private async writeState(databasePath: string): Promise<void> {
    const state: DaemonState = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot: this.options.projectRoot,
      databasePath,
    };
    await writeFile(
      join(this.dataDir, 'daemon.state.json'),
      JSON.stringify(state, null, 2),
      'utf8',
    );
  }

  private log(
    level: 'info' | 'warn' | 'error',
    message: string,
    meta?: Record<string, unknown>,
  ): void {
    const format = this.options.logFormat ?? 'human';
    if (format === 'json') {
      process.stderr.write(
        JSON.stringify({ level, message, ...meta, t: new Date().toISOString() }) + '\n',
      );
    } else {
      const metaStr = meta ? ' ' + JSON.stringify(meta) : '';
      process.stderr.write(`[${level.toUpperCase()}] ${message}${metaStr}\n`);
    }
  }
}

function formatInterventionNotification(
  intervention: import('@dark-kitchen/core').Intervention,
): string {
  const code = interventionCode(intervention.id);
  const lines = [
    '🍳 Dark Kitchen — Intervention',
    '',
    `Code: ${code}`,
    `Kind: ${intervention.kind}`,
    `Summary: ${intervention.summary}`,
  ];
  if (intervention.details) lines.push('', `Details: ${intervention.details}`);
  lines.push(
    '',
    'How to respond (reply to THIS message, or quote the Code):',
    '  • your answer → route it to this question',
    '  • retry → resume the task',
    '  • approve → approve a pending gate',
    '  • stop → block the task',
    '  • switch-harness <profile-id> → restart a failed agent with that configured profile',
    `  • or give Code ${code} to the MCP operator (dk_resolve_intervention) to unblock`,
  );
  return lines.join('\n');
}

function interventionActions(
  intervention: import('@dark-kitchen/core').Intervention,
): readonly import('@dark-kitchen/channels').MessageAction[] {
  if (intervention.kind === 'approval' || intervention.kind === 'destructive-action') {
    return [
      { id: 'approve', label: 'Approve', value: 'approve' },
      { id: 'stop', label: 'Stop', value: 'stop' },
    ];
  }
  if (
    intervention.kind === 'agent-failure' ||
    intervention.kind === 'stuck-agent' ||
    intervention.kind === 'auth' ||
    intervention.kind === 'quota' ||
    intervention.kind === 'rate-limit'
  ) {
    return [
      { id: 'retry', label: 'Retry', value: 'retry' },
      { id: 'stop', label: 'Stop', value: 'stop' },
    ];
  }
  return [];
}
