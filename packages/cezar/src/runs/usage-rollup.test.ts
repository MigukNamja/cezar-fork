import { describe, expect, it } from 'vitest';
import { inputCacheSplit, runUsagePartialReason } from '@open-mercato/cezar-contract';
import { rollUpDirectionalUsage } from './usage-rollup.ts';

const task = { kind: 'agent', inputTokens: 987157, outputTokens: 11911, cacheReadTokens: 911812, cacheWriteTokens: 75297 };
const cont = { kind: 'agent', inputTokens: 238080, outputTokens: 2236, cacheReadTokens: 159931, cacheWriteTokens: 78141 };

describe('rollUpDirectionalUsage', () => {
  it('sums steps and their cache parts without adding the parts to the total', () => {
    expect(rollUpDirectionalUsage([task, cont, { kind: 'check' }])).toEqual({
      inputTokens: 1225237,
      outputTokens: 14147,
      cacheReadTokens: 1071743,
      cacheWriteTokens: 153438,
    });
  });

  it('counts a step whose turn never completed by the turns that did, and a running run by its steps so far', () => {
    const live = { kind: 'agent', inputTokens: 184053, outputTokens: 900 };
    expect(rollUpDirectionalUsage([live])).toMatchObject({ inputTokens: 184053, outputTokens: 900 });
  });

  it('drops the split when any contributing step predates it, never reporting zero cache', () => {
    const legacy = { kind: 'agent', inputTokens: 50, outputTokens: 5 };
    const out = rollUpDirectionalUsage([task, legacy]);
    expect(out.inputTokens).toBe(987207);
    expect(out.cacheReadTokens).toBeUndefined();
    expect(out.cacheWriteTokens).toBeUndefined();
  });

  it('is absent when no step reported usage', () => {
    expect(rollUpDirectionalUsage([{ kind: 'agent' }]).inputTokens).toBeUndefined();
  });
});

describe('run usage derivations', () => {
  it('flags a continue step with 4 turns started and 3 recorded as partial', () => {
    const steps = [{ kind: 'agent' as const, iterations: 1, inputTokens: 9, usageTurnsStarted: 4, usageTurnsRecorded: 3 }];
    expect(runUsagePartialReason({ status: 'review', steps })).toBe('1 turn started but never completed');
  });

  it('is complete for a settled run with every turn recorded', () => {
    const steps = [{ kind: 'agent' as const, iterations: 1, inputTokens: 9, usageTurnsStarted: 2, usageTurnsRecorded: 2 }];
    expect(runUsagePartialReason({ status: 'done', steps })).toBeUndefined();
  });

  it('splits input into fresh, read and write, and is unavailable for a legacy run', () => {
    expect(inputCacheSplit(988_000, 911_812, 75_297)).toEqual({ total: 988_000, fresh: 891, cacheRead: 911_812, cacheWrite: 75_297 });
    expect(inputCacheSplit(988_000, undefined, undefined)).toBeUndefined();
  });
});
