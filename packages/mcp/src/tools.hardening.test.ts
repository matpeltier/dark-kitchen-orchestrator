import { describe, expect, it } from 'vitest';
import type { DomainEventOfType } from '@dark-kitchen/core';
import { VerificationUnconfiguredError } from '@dark-kitchen/verification';
import { evaluateTaskReadiness } from '@dark-kitchen/runtime';
import { handleTool, type McpContext } from './tools.js';

function contextWith(overrides: Record<string, unknown>): McpContext {
  // The handlers under test only touch the collaborators they declare; partial
  // fakes keep each case focused on one behavior.
  return overrides as unknown as McpContext;
}

function expectOk<T>(result: { readonly success: boolean; readonly data?: unknown }): T {
  if (!result.success) throw new Error('Expected tool success');
  return result.data as T;
}

describe('durable agent operation envelope (#9/#31)', () => {
  it('returns accepted + operationId immediately for slow operations and records completion', async () => {
    const events: Array<DomainEventOfType<'agent.operation'>> = [];
    let resolveSend: (() => void) | undefined;
    const ctx = contextWith({
      store: {
        appendEvent: async (event: never) => {
          if ((event as { type: string }).type === 'agent.operation') {
            events.push(event as DomainEventOfType<'agent.operation'>);
          }
        },
      },
      agentControls: {
        sendInstruction: async () => {
          await new Promise<void>((resolve) => {
            resolveSend = resolve;
          });
        },
      },
    });
    const pending = handleTool(
      'dk_send_instruction',
      { sessionId: 's1', instruction: 'continue', waitMs: 0 },
      ctx,
    );
    const accepted = await pending;
    const data = expectOk<{ operationId: string; status: string }>(accepted);
    expect(data.status).toBe('dispatched');
    expect(data.operationId).toBeTruthy();

    resolveSend?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const statuses = events
      .filter((event) => event.payload.operationId === data.operationId)
      .map((event) => event.payload.status);
    expect(statuses).toEqual(['dispatched', 'completed']);
  });

  it('records failures durably and surfaces the error', async () => {
    const events: Array<DomainEventOfType<'agent.operation'>> = [];
    const ctx = contextWith({
      store: {
        appendEvent: async (event: never) => {
          if ((event as { type: string }).type === 'agent.operation') {
            events.push(event as DomainEventOfType<'agent.operation'>);
          }
        },
      },
      runtimeControls: {
        restartAgent: async () => {
          throw new Error('Runtime "acpx:x" is unavailable');
        },
      },
    });
    const result = await handleTool('dk_restart_agent', { sessionId: 'ghost', waitMs: 5_000 }, ctx);
    expect(result.success).toBe(false);
    const statuses = events.map((event) => event.payload.status);
    expect(statuses).toEqual(['dispatched', 'failed']);
    expect(events.at(-1)?.payload.error).toContain('unavailable');
  });

  it('passes caller requestId through so retries stay idempotent', async () => {
    let seenOptions: unknown;
    const ctx = contextWith({
      agentControls: {
        sendInstruction: async (_sessionId: unknown, _instruction: unknown, options: unknown) => {
          seenOptions = options;
        },
      },
    });
    const result = await handleTool(
      'dk_send_instruction',
      { sessionId: 's', instruction: 'i', requestId: 'cmd-42', waitMs: 1000 },
      ctx,
    );
    expect(result.success).toBe(true);
    expect(seenOptions).toEqual({ requestId: 'cmd-42' });
  });

  it('dk_get_operation returns the latest durable status', async () => {
    const events: Array<DomainEventOfType<'agent.operation'>> = [];
    const record = async (event: never): Promise<void> => {
      if ((event as { type: string }).type === 'agent.operation') {
        events.push(event as DomainEventOfType<'agent.operation'>);
      }
    };
    const ctx = contextWith({
      store: {
        appendEvent: record,
        listEvents: async () => [...events],
      },
      agentControls: {
        interruptAndSend: async () => undefined,
      },
    });
    await handleTool(
      'dk_interrupt_agent',
      { sessionId: 's2', instruction: 'stop it', waitMs: 100 },
      ctx,
    );
    // The dispatch event is written before the work starts.
    const operationId = events[0]?.payload.operationId ?? '';
    const status = await handleTool('dk_get_operation', { operationId }, ctx);
    if (!status.success) throw new Error(String(status.error));
    expect((status.data as { operationId: string }).operationId).toBe(operationId);
  });
});

describe('scheduler/tracker hygiene tools', () => {
  it('dk_stop_task with blockOnTracker=false leaves the tracker untouched (#6)', async () => {
    const setBlockedCalls: string[] = [];
    const stoppedTasks: string[] = [];
    const ctx = contextWith({
      supervisor: {
        stopTask: (taskId: string) => stoppedTasks.push(String(taskId)),
      },
      tracker: {
        setBlocked: async (taskId: string) => {
          setBlockedCalls.push(String(taskId));
        },
      },
    });
    const result = await handleTool('dk_stop_task', { taskId: 't-1', blockOnTracker: false }, ctx);
    expect(result.success).toBe(true);
    expect(stoppedTasks).toEqual(['t-1']);
    expect(setBlockedCalls).toHaveLength(0);
    expect(expectOk<{ blockedOnTracker: boolean }>(result).blockedOnTracker).toBe(false);
  });

  it('dk_forget_task_bookkeeping clears scheduler state without blocking (#6)', async () => {
    const forgotten: string[] = [];
    const ctx = contextWith({
      supervisor: {
        forgetBookkeeping: (taskId: string) => forgotten.push(String(taskId)),
      },
    });
    const result = await handleTool('dk_forget_task_bookkeeping', { taskId: 't-9' }, ctx);
    expect(forgotten).toEqual(['t-9']);
    expect(expectOk<{ trackerTouched: boolean }>(result).trackerTouched).toBe(false);
  });

  it('maps VerificationUnconfiguredError to a terminal configuration_error (#33)', async () => {
    const ctx = contextWith({
      verification: {
        request: async () => {
          throw new VerificationUnconfiguredError(
            'Task t-1 declares no verification profile requirement.',
          );
        },
      },
    });
    const result = await handleTool('dk_request_verification', { taskId: 't-1' }, ctx);
    expect(result.success).toBe(false);
    expect((result as { code: string }).code).toBe('configuration_error');
    expect((result as { retryable: boolean }).retryable).toBe(false);
  });

  it('dk_explain_task_readiness distinguishes exploratory-only from ready (#32)', async () => {
    const graph = {
      projectId: 'p',
      tasks: [
        { id: 'issue-8', status: 'active', labels: ['dk:ready'] },
        { id: 'issue-9', status: 'ready', labels: ['dk:exploratory'] },
      ],
      dependencies: [{ taskId: 'issue-9', dependsOnTaskId: 'issue-8', kind: 'blocks' }],
    };
    const ctx = contextWith({
      trackerControls: { getGraph: async () => graph },
    });
    const verdict = await handleTool(
      'dk_explain_task_readiness',
      { projectId: 'p', taskId: 'issue-9' },
      ctx,
    );
    if (!verdict.success) throw new Error(String(verdict.error));
    expect((verdict.data as { eligibility: string }).eligibility).toBe('exploratory-only');

    // And the pure evaluator agrees a clean graph is genuinely ready.
    expect(
      evaluateTaskReadiness({ status: 'ready', labels: ['dk:ready'] }, [
        { taskId: 'issue-8' as never, status: 'completed' },
      ]).eligibility,
    ).toBe('ready');
  });
});
