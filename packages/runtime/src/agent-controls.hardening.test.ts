import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSession } from '@dark-kitchen/core';
import {
  createAgentSessionId,
  createExecutionNodeId,
  createRunId,
  createTaskId,
  createWorkspaceId,
} from '@dark-kitchen/core';
import type {
  HarnessProfile,
  HarnessRuntime,
  HarnessSessionEvent,
  StartSessionInput,
} from '@dark-kitchen/harness';
import { SqliteRuntimeStore } from '@dark-kitchen/runtime-store-sqlite';
import { DefaultAgentControlService } from './agent-controls.js';

const PROFILE: HarnessProfile = { managed: true, id: 'codex', kind: 'codex' };

describe('DefaultAgentControlService operational hardening', () => {
  let databaseDir: string;
  let store: SqliteRuntimeStore;

  beforeEach(async () => {
    databaseDir = await mkdtemp(join(tmpdir(), 'dk-agent-controls-'));
    store = await SqliteRuntimeStore.open({ databasePath: join(databaseDir, 'store.db') });
  });

  afterEach(async () => {
    store.close();
    await rm(databaseDir, { recursive: true, force: true });
  });

  function makeSession(id: string): AgentSession {
    const now = new Date().toISOString();
    return {
      id: createAgentSessionId(id),
      runId: createRunId('run-1'),
      taskId: createTaskId('task-1'),
      executionNodeId: createExecutionNodeId('node-1'),
      workspaceId: createWorkspaceId('/tmp/ws'),
      state: 'running',
      createdAt: now,
      updatedAt: now,
    };
  }

  function makeRuntime(): HarnessRuntime & { failSession: (id: string) => void } {
    const handlers = new Map<string, (event: HarnessSessionEvent) => void>();
    const runtime = {
      id: 'acpx:codex',
      kind: 'codex',
      capabilities: {
        supported: new Set([
          'sessions.persistent',
          'sessions.resume',
          'sessions.cancel',
          'sessions.live-instructions',
        ]),
      },
      async startSession(input: StartSessionInput) {
        return {
          id: createAgentSessionId(`acpx-${Math.random()}`),
          runId: input.runId,
          taskId: input.taskId,
          workspaceId: input.workspaceId,
          profile: input.profile,
          state: 'running' as const,
        };
      },
      async sendPrompt() {},
      async cancelSession(sessionId: string | symbol) {
        handlers.get(String(sessionId))?.({
          sessionId: sessionId as never,
          state: 'cancelled',
        });
        handlers.get(String(sessionId))?.({
          sessionId: sessionId as never,
          state: 'stopped',
        });
      },
      async resumeSession(sessionId: string | symbol) {
        return {
          id: sessionId as never,
          runId: createRunId('run-1'),
          taskId: createTaskId('task-1'),
          workspaceId: createWorkspaceId('/tmp/ws'),
          profile: PROFILE,
          state: 'running' as const,
        };
      },
      async stopSession() {},
      async getSession() {
        return undefined;
      },
      subscribe(sessionId: string | symbol, handler: (event: HarnessSessionEvent) => void) {
        handlers.set(String(sessionId), handler);
        return () => handlers.delete(String(sessionId));
      },
      failSession(id: string) {
        handlers.get(id)?.({ sessionId: createAgentSessionId(id), state: 'failed' });
      },
    };
    return runtime as never;
  }

  it('fails stale sessions and reports stuck-agent (#4)', async () => {
    const staleSession = makeSession('stale');
    const freshSession = makeSession('fresh');
    const reportRuntimeFailure = vi.fn();
    const controls = new DefaultAgentControlService({
      store,
      resolveRuntime: () => makeRuntime(),
      stalenessTimeoutMs: 1_000,
      reportRuntimeFailure,
    });
    await controls.registerSession({
      session: staleSession,
      runtime: makeRuntime(),
      profile: PROFILE,
      initialPrompt: 'x',
      roleId: 'implementer',
    });
    await controls.registerSession({
      session: freshSession,
      runtime: makeRuntime(),
      profile: PROFILE,
      initialPrompt: 'x',
      roleId: 'implementer',
    });
    const old = new Date(Date.now() - 60_000).toISOString();
    await store.saveAgentSessionRuntimeBinding({
      ...((await store.getAgentSessionRuntimeBinding(staleSession.id)) as object),
      lastActivityAt: old,
    } as never);

    const result = await controls.reconcileStaleAgents();
    expect(result.stalled.map(String)).toEqual([String(staleSession.id)]);
    expect((await store.getAgentSession(staleSession.id))?.state).toBe('failed');
    expect(reportRuntimeFailure).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'stuck-agent', runId: staleSession.runId }),
    );
    expect((await store.getAgentSession(freshSession.id))?.state).toBe('running');
  });

  it('flags stale sessions in inspection (#30)', async () => {
    const session = makeSession('inspect-stale');
    const controls = new DefaultAgentControlService({
      store,
      resolveRuntime: () => makeRuntime(),
      stalenessTimeoutMs: 60_000,
    });
    await controls.registerSession({
      session,
      runtime: makeRuntime(),
      profile: PROFILE,
      initialPrompt: 'x',
    });
    await store.saveAgentSessionRuntimeBinding({
      ...((await store.getAgentSessionRuntimeBinding(session.id)) as object),
      lastActivityAt: new Date(Date.now() - 120_000).toISOString(),
    } as never);
    const inspection = await controls.getAgent(String(session.id));
    expect(inspection?.isStale).toBe(true);
  });

  it('does not create a duplicate active role session on restart (#8)', async () => {
    const source = makeSession('source');
    const controls = new DefaultAgentControlService({
      store,
      resolveRuntime: () => makeRuntime(),
    });
    // Terminal source session with its binding.
    const stoppedSource: AgentSession = {
      ...source,
      state: 'failed',
      completedAt: new Date().toISOString(),
    };
    await controls.registerSession({
      session: stoppedSource,
      runtime: makeRuntime(),
      profile: PROFILE,
      initialPrompt: 'work',
      roleId: 'implementer',
    });
    // A live sibling for the same (task, workspace, role) already exists.
    const sibling = makeSession('sibling');
    await controls.registerSession({
      session: sibling,
      runtime: makeRuntime(),
      profile: PROFILE,
      initialPrompt: 'work',
      roleId: 'implementer',
    });

    const replacement = await controls.restartSession(source.id);
    expect(replacement.id).toBe(sibling.id);
  });
});
