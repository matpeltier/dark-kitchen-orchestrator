import { describe, expect, it, vi } from 'vitest';
import {
  createProjectId,
  createRunId,
  createTaskId,
  type Task,
  type TaskDependency,
} from '@dark-kitchen/core';
import { evaluateTaskReadiness, RunSupervisor } from './scheduler.js';

const projectId = createProjectId('proj');

function makeTask(id: string, status: Task['status']): Task {
  return {
    id: createTaskId(id),
    projectId,
    title: id,
    status,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function makeDependency(taskId: string, dependsOnTaskId: string): TaskDependency {
  return {
    id: createTaskId(`${taskId}->${dependsOnTaskId}`) as unknown as TaskDependency['id'],
    taskId: createTaskId(taskId),
    dependsOnTaskId: createTaskId(dependsOnTaskId),
    kind: 'blocks',
  };
}

describe('RunSupervisor auto-promotion of dependents', () => {
  it('promotes a backlog task whose dependencies are all completed and launches it', async () => {
    const launched: string[] = [];
    const promoteToReady = vi.fn().mockResolvedValue(undefined);
    const supervisor = new RunSupervisor(
      { maxParallelTasks: 4, projectId },
      async (taskId) => {
        launched.push(String(taskId));
        return createRunId(`run-${String(taskId)}`);
      },
      { promoteToReady },
    );

    const tasks = [makeTask('a', 'completed'), makeTask('b', 'backlog')];
    const dependencies = [makeDependency('b', 'a')];

    const launchedIds = await supervisor.tick(tasks, dependencies);
    expect(promoteToReady).toHaveBeenCalledWith(createTaskId('b'));
    expect(launchedIds.map(String)).toEqual([createTaskId('b').toString()]);
  });

  it('does not promote when a dependency is not completed', async () => {
    const promoteToReady = vi.fn().mockResolvedValue(undefined);
    const supervisor = new RunSupervisor(
      { maxParallelTasks: 4, projectId },
      async () => createRunId('run-x'),
      {
        promoteToReady,
      },
    );

    const tasks = [makeTask('a', 'active'), makeTask('b', 'backlog')];
    const dependencies = [makeDependency('b', 'a')];

    const launchedIds = await supervisor.tick(tasks, dependencies);
    expect(promoteToReady).not.toHaveBeenCalled();
    expect(launchedIds).toHaveLength(0);
  });

  it('skips promotion when autoPromoteDependents is disabled', async () => {
    const promoteToReady = vi.fn().mockResolvedValue(undefined);
    const supervisor = new RunSupervisor(
      { maxParallelTasks: 4, projectId, autoPromoteDependents: false },
      async () => createRunId('run-x'),
      { promoteToReady },
    );

    const tasks = [makeTask('a', 'completed'), makeTask('b', 'backlog')];
    const dependencies = [makeDependency('b', 'a')];

    const launchedIds = await supervisor.tick(tasks, dependencies);
    expect(promoteToReady).not.toHaveBeenCalled();
    expect(launchedIds).toHaveLength(0);
  });

  it('does not launch nor throw when the tracker sync fails', async () => {
    const launched: string[] = [];
    const promoteToReady = vi.fn().mockRejectedValue(new Error('tracker down'));
    const supervisor = new RunSupervisor(
      { maxParallelTasks: 4, projectId },
      async (taskId) => {
        launched.push(String(taskId));
        return createRunId(`run-${String(taskId)}`);
      },
      { promoteToReady },
    );

    const tasks = [makeTask('a', 'completed'), makeTask('b', 'backlog')];
    const dependencies = [makeDependency('b', 'a')];

    await expect(supervisor.tick(tasks, dependencies)).resolves.toHaveLength(0);
    expect(launched).toHaveLength(0);
  });
});

describe('RunSupervisor ghost-run reconciliation and bookkeeping', () => {
  it('drops active-run entries whose run is terminal in the store (#5)', async () => {
    const supervisor = new RunSupervisor({ maxParallelTasks: 1, projectId }, async () =>
      createRunId('run-ghost'),
    );
    const taskId = createTaskId('finished');
    supervisor.recoverActive(taskId, createRunId('run-finished'));

    const store = {
      getRun: async (_runId: string) => ({ state: 'completed' as const }),
      listAgentSessions: async () => [],
    };
    await expect(supervisor.reconcileWithStore(store)).resolves.toEqual([taskId]);
    expect(supervisor.isActive(taskId)).toBe(false);
    // Slots are freed again.
    expect([...supervisor.getActiveRuns().keys()]).toHaveLength(0);
  });

  it('keeps entries whose run is running with an active session', async () => {
    const supervisor = new RunSupervisor({ maxParallelTasks: 4, projectId }, async () =>
      createRunId('run-live'),
    );
    const taskId = createTaskId('live');
    const runId = createRunId('run-live');
    supervisor.recoverActive(taskId, runId);

    const store = {
      getRun: async () => ({ state: 'running' }),
      listAgentSessions: async () => [{ runId, state: 'running' as const }],
    };
    await expect(supervisor.reconcileWithStore(store)).resolves.toEqual([]);
    expect(supervisor.isActive(taskId)).toBe(true);
  });

  it('drops interrupted runs with no active sessions (#30 ghosts)', async () => {
    const supervisor = new RunSupervisor({ maxParallelTasks: 2, projectId }, async () =>
      createRunId('run-x'),
    );
    const taskId = createTaskId('cut-off');
    supervisor.recoverActive(taskId, createRunId('run-cut'));
    const store = {
      getRun: async () => ({ state: 'interrupted' }),
      listAgentSessions: async () => [{ runId: createRunId('other'), state: 'completed' as const }],
    };
    await expect(supervisor.reconcileWithStore(store)).resolves.toEqual([taskId]);
  });

  it('forgetBookkeeping clears active/completed/paused without pausing (#6)', () => {
    const supervisor = new RunSupervisor({ maxParallelTasks: 4, projectId }, async () =>
      createRunId('run-r'),
    );
    const taskId = createTaskId('ghost');
    supervisor.stopTask(taskId);
    expect(supervisor.getPausedTasks().has(taskId)).toBe(true);

    supervisor.forgetBookkeeping(taskId);
    expect(supervisor.getPausedTasks().has(taskId)).toBe(false);
    expect(supervisor.getCompletedTasks().has(taskId)).toBe(false);
    expect(supervisor.isActive(taskId)).toBe(false);

    supervisor.completeTask(taskId);
    supervisor.forgetBookkeeping(taskId);
    expect(supervisor.getCompletedTasks().has(taskId)).toBe(false);
  });
});

describe('evaluateTaskReadiness typed gate (#20/#32)', () => {
  it('reports ready only when status is ready and every blocker completed', () => {
    expect(
      evaluateTaskReadiness({ status: 'ready' }, [
        { taskId: createTaskId('dep'), status: 'completed' },
      ]),
    ).toEqual({ eligibility: 'ready', reasons: [] });
  });

  it('blocks with reasons when prerequisites are unmet', () => {
    const verdict = evaluateTaskReadiness({ status: 'ready', labels: ['dk:ready'] }, [
      { taskId: createTaskId('pilot'), status: 'active' },
    ]);
    expect(verdict.eligibility).toBe('blocked');
    expect(verdict.reasons.join(' ')).toContain('pilot');
  });

  it('marks explicitly labelled tasks exploratory-only instead of ready', () => {
    const verdict = evaluateTaskReadiness(
      { status: 'ready', labels: ['dk:ready', 'dk:exploratory'] },
      [{ taskId: createTaskId('pilot'), status: 'blocked' }],
    );
    expect(verdict.eligibility).toBe('exploratory-only');
  });
});

describe('reconcileWithStore grace window (#review 4)', () => {
  it('keeps a fresh non-terminal run that has no session yet (setup phase)', async () => {
    const supervisor = new RunSupervisor({ maxParallelTasks: 1, projectId }, async () =>
      createRunId('run-boot'),
    );
    const taskId = createTaskId('booting');
    const runId = createRunId(`run-${String(taskId)}`);
    supervisor.recoverActive(taskId, runId);
    const store = {
      getRun: async () => ({ state: 'running', updatedAt: new Date().toISOString() }),
      listAgentSessions: async () => [],
    };
    await expect(supervisor.reconcileWithStore(store)).resolves.toEqual([]);
    expect(supervisor.isActive(taskId)).toBe(true);
  });

  it('drops a non-terminal session-less run whose record went quiet past the grace', async () => {
    const supervisor = new RunSupervisor({ maxParallelTasks: 2, projectId }, async () =>
      createRunId('run-quiet'),
    );
    const taskId = createTaskId('quiet');
    supervisor.recoverActive(taskId, createRunId('run-quiet'));
    const old = new Date(Date.now() - 30 * 60_000).toISOString();
    const store = {
      getRun: async () => ({ state: 'running', updatedAt: old }),
      listAgentSessions: async () => [],
    };
    await expect(
      supervisor.reconcileWithStore(store, { staleGraceMs: 10 * 60_000 }),
    ).resolves.toEqual([taskId]);
  });
});
