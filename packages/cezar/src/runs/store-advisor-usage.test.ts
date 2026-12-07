import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore } from './store.ts';

describe('advisor usage on a run', () => {
  it('counts advisor spend into the step and run cost and keeps it apart per model, across a reload', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-advisor-usage-'));
    const store = RunStore.open(dir);
    try {
      const r = store.createRun({ title: 'Advised', task: 't', workflow: 'build', steps: [{ id: 'a', name: 'A', kind: 'agent' }] });
      store.updateStep(r.id, 'a', { costUsd: 0.01 });
      store.recordAdvisorUsage(r.id, 'a', { model: 'anthropic/claude-opus-5-5', inputTokens: 1000, outputTokens: 200, usd: 0.5 }, 0.51);
      store.recordAdvisorUsage(r.id, 'a', { model: 'anthropic/claude-opus-5-5', inputTokens: 500, outputTokens: 100, usd: 0.25 }, 0.76);
      const run = store.getRun(r.id)!;
      expect(run.costUsd).toBeCloseTo(0.76);
      expect(run.advisorCostUsd).toBeCloseTo(0.75);
      expect(run.steps[0]!.advisorUsage).toEqual([
        { model: 'anthropic/claude-opus-5-5', inputTokens: 1500, outputTokens: 300, costUsd: 0.75 },
      ]);
      store.flush();
      expect(RunStore.open(dir).getRun(r.id)?.steps[0]?.advisorUsage?.[0]?.costUsd).toBeCloseTo(0.75);
    } finally {
      store.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records tokens of an unpriced call without inventing a cost', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-advisor-usage-'));
    const store = RunStore.open(dir);
    try {
      const r = store.createRun({ title: 'Advised', task: 't', workflow: 'build', steps: [{ id: 'a', name: 'A', kind: 'agent' }] });
      store.recordAdvisorUsage(r.id, 'a', { model: 'x/y', inputTokens: 5, outputTokens: 1 }, 0);
      const run = store.getRun(r.id)!;
      expect(run.costUsd).toBeUndefined();
      expect(run.advisorCostUsd).toBeUndefined();
      expect(run.steps[0]!.advisorUsage).toEqual([{ model: 'x/y', inputTokens: 5, outputTokens: 1 }]);
    } finally {
      store.flush();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
