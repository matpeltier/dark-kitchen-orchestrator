import { describe, expect, it } from 'vitest';
import { assessEvidenceCompleteness, isNonFastForwardRejection } from './workflow-executor.js';

describe('assessEvidenceCompleteness (#29)', () => {
  it('flags runs with no commits, no evidence and no summary', () => {
    const verdict = assessEvidenceCompleteness({ commits: [], summary: '   ' });
    expect(verdict.hasNoEvidence).toBe(true);
    expect(verdict.missing).toEqual(['commits', 'evidenceRefs', 'summary']);
  });

  it('accepts runs that produced commits even without evidence refs', () => {
    const verdict = assessEvidenceCompleteness({
      commits: ['abc123'],
      summary: 'Implemented the thing',
    });
    expect(verdict.hasNoEvidence).toBe(false);
  });

  it('accepts evidence-only runs', () => {
    expect(
      assessEvidenceCompleteness({
        commits: [],
        evidenceRefs: ['data/derived/run/report.json'],
        summary: '',
      }).hasNoEvidence,
    ).toBe(false);
  });
});

describe('isNonFastForwardRejection (#17)', () => {
  it('recognizes the standard git rejections', () => {
    expect(
      isNonFastForwardRejection(
        'To github.com/o/r\n ! [rejected] HEAD -> refs/heads/x (non-fast-forward)\nerror: failed to push some refs',
      ),
    ).toBe(true);
    expect(isNonFastForwardRejection('! [rejected] main -> main (fetch first)')).toBe(true);
    expect(
      isNonFastForwardRejection(
        'Updates were rejected because the tip of your current branch is behind its remote counterpart',
      ),
    ).toBe(true);
  });

  it('ignores unrelated push failures', () => {
    expect(isNonFastForwardRejection('fatal: Authentication failed')).toBe(false);
    expect(
      isNonFastForwardRejection('ERROR: The key you are authenticating with has expired'),
    ).toBe(false);
  });
});
