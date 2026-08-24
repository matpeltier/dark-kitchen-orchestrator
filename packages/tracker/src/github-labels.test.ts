import { describe, expect, it } from 'vitest';
import { createTaskId } from '@dark-kitchen/core';
import { GitHubIssuesAdapter } from './github-issues.js';

function issueNumberFrom(taskId: ReturnType<typeof String>): number {
  return Number(taskId.split('#')[1]);
}

function makeOctokit(initial: {
  state: 'open' | 'closed';
  labels: string[];
  updates: Array<Record<string, unknown>>;
}) {
  return {
    issues: {
      get: async () => ({
        data: {
          state: initial.state,
          labels: initial.labels.map((name) => ({ name })),
        },
      }),
      update: async (input: Record<string, unknown>) => {
        initial.updates.push(input);
        if (typeof input['labels'] !== 'undefined') {
          const next = (input['labels'] as string[]).map((label) => ({ name: label }));
          initial.labels = next.map((label) => label.name ?? '');
        }
        return {
          data: {
            state: (input['state'] as string) ?? initial.state,
            labels: initial.labels.map((name) => ({ name })),
            number: issueNumberFrom(String(input['issue_number'])),
            title: 't',
          },
        };
      },
    },
  };
}

describe('GitHubIssuesAdapter.normalizeLabels (#19)', () => {
  it('replaces every dk:* state label with the single implied label', async () => {
    const updates: Array<Record<string, unknown>> = [];
    const octokit = makeOctokit({
      state: 'closed',
      labels: ['dk:blocked', 'dk:ready', 'bug', 'dk:active'],
      updates,
    });
    const adapter = new GitHubIssuesAdapter({ owner: 'o', repo: 'r', token: '' }, octokit as never);
    await adapter.normalizeLabels(createTaskId('github-issues:o/r#3'));
    expect(updates).toHaveLength(1);
    const labels = updates[0]?.['labels'] as string[];
    expect(labels.filter((label) => label.startsWith('dk:'))).toEqual(['dk:completed']);
    expect(labels).toContain('bug');
  });

  it('keeps an open blocked task blocked and preserves non-state dk labels', async () => {
    const updates: Array<Record<string, unknown>> = [];
    const octokit = makeOctokit({
      state: 'open',
      labels: ['dk:blocked', 'dk:exploratory'],
      updates,
    });
    const adapter = new GitHubIssuesAdapter({ owner: 'o', repo: 'r', token: '' }, octokit as never);
    const task = await adapter.normalizeLabels(createTaskId('github-issues:o/r#9'));
    const labels = updates[0]?.['labels'] as string[];
    expect(labels.filter((label) => label.startsWith('dk:')).sort()).toEqual([
      'dk:blocked',
      'dk:exploratory',
    ]);
    expect(String(task.status)).toBe('blocked');
  });
});
