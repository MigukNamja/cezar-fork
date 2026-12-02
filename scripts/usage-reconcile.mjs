#!/usr/bin/env node
// Read-only: compares each run's stored step usage with its raw ndjson events. Writes nothing.
// Usage: node scripts/usage-reconcile.mjs [--data-dir .ai/cezar] [--run <id-prefix>] [--tolerance 0.01] [--since <iso>]
// Runs started before be9dd93 (pi turn usage overwritten per message) flag by design; --since skips them.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: { 'data-dir': { type: 'string', default: '.ai/cezar' }, run: { type: 'string' }, tolerance: { type: 'string', default: '0.01' }, since: { type: 'string' } },
});
const dir = values['data-dir'];
const tol = Number(values.tolerance);
const sumKeys = ['input', 'output', 'cacheRead', 'cacheWrite'];

const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, hasCost: false, n: 0 });
const add = (acc, usage, cost) => {
  for (const k of sumKeys) acc[k] += usage?.[k] ?? 0;
  if (typeof cost === 'number') { acc.cost += cost; acc.hasCost = true; }
  acc.n += 1;
};
const weighted = (a) => a.input + 0.1 * a.cacheRead + 1.25 * a.cacheWrite + a.output;
const off = (a, b) => Math.abs(a - b) > Math.max(1, tol * Math.max(Math.abs(a), Math.abs(b)));

function readEvents(id) {
  const file = join(dir, 'runs', `${id}.ndjson`);
  if (!existsSync(file)) return undefined;
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}

function foldSteps(events) {
  const steps = new Map();
  const get = (id) => steps.get(id) ?? steps.set(id, { turns: zero(), messages: zero(), started: 0 }).get(id);
  for (const e of events) {
    if (!e.stepId) continue;
    if (e.type === 'turn.started') get(e.stepId).started += 1;
    else if (e.type === 'turn.completed' && e.usage) add(get(e.stepId).turns, e.usage, e.costUsd);
    else if (e.type === 'usage.updated' && e.usage) add(get(e.stepId).messages, e.usage, e.costUsd);
  }
  return steps;
}

function checkStep(step, raw) {
  const bad = [];
  const { turns, messages } = raw;
  const stored = { input: step.inputTokens, output: step.outputTokens };
  if (stored.output !== undefined && off(stored.output, turns.output)) bad.push(`output stored ${stored.output} vs turns ${turns.output}`);
  if (stored.input !== undefined) {
    const withCache = turns.input + turns.cacheRead + turns.cacheWrite;
    if (off(stored.input, withCache) && off(stored.input, turns.input)) bad.push(`input stored ${stored.input} vs turns ${withCache} (fresh ${turns.input})`);
  }
  if (step.cacheReadTokens !== undefined && off(step.cacheReadTokens, turns.cacheRead)) bad.push(`cacheRead stored ${step.cacheReadTokens} vs turns ${turns.cacheRead}`);
  if (step.cacheWriteTokens !== undefined && off(step.cacheWriteTokens, turns.cacheWrite)) bad.push(`cacheWrite stored ${step.cacheWriteTokens} vs turns ${turns.cacheWrite}`);
  if (step.cacheReadTokens !== undefined && step.inputTokens !== undefined && step.cacheReadTokens + (step.cacheWriteTokens ?? 0) > step.inputTokens) bad.push('cache parts exceed input total');
  if (turns.hasCost && step.costUsd !== undefined && off(step.costUsd, turns.cost)) bad.push(`cost stored ${step.costUsd} vs turn sum ${turns.cost.toFixed(6)}`);
  if (turns.hasCost && messages.hasCost && off(turns.cost, messages.cost)) bad.push(`turn cost ${turns.cost.toFixed(6)} vs per-message cost sum ${messages.cost.toFixed(6)}`);
  for (const k of sumKeys) if (messages.n && turns.n && off(turns[k], messages[k]) && step.usageTurnsStarted === step.usageTurnsRecorded) bad.push(`${k}: turn ${turns[k]} vs per-message sum ${messages[k]}`);
  if (messages.n && step.tokensUsed > 0 && off(step.tokensUsed, weighted(messages))) bad.push(`tokensUsed ${step.tokensUsed} vs weighted ${Math.round(weighted(messages))}`);
  return bad;
}

const runsFile = join(dir, 'runs.json');
if (!existsSync(runsFile)) { console.error(`no ${runsFile}`); process.exit(2); }
const runs = JSON.parse(readFileSync(runsFile, 'utf8')).filter((r) => (!values.run || r.id.startsWith(values.run)) && (!values.since || (r.createdAt ?? '') >= values.since));
let flagged = 0;
for (const run of runs) {
  const events = readEvents(run.id);
  if (!events) { console.log(`SKIP ${run.id.slice(0, 8)} no ndjson`); continue; }
  const raw = foldSteps(events);
  const problems = [];
  for (const step of run.steps ?? []) {
    const r = raw.get(step.id);
    if (r) for (const b of checkStep(step, r)) problems.push(`${step.id}: ${b}`);
  }
  const fold = (key) => (run.steps ?? []).reduce((n, s) => n + (s[key] ?? 0), 0);
  if (run.inputTokens !== undefined && off(run.inputTokens, fold('inputTokens'))) problems.push(`run input ${run.inputTokens} vs step sum ${fold('inputTokens')}`);
  if (run.costUsd !== undefined && off(run.costUsd, fold('costUsd'))) problems.push(`run cost ${run.costUsd} vs step sum ${fold('costUsd')}`);
  if (problems.length) { flagged += 1; console.log(`FLAG ${run.id.slice(0, 8)}\n  ${problems.join('\n  ')}`); }
  else console.log(`ok   ${run.id.slice(0, 8)}`);
}
console.log(`${runs.length} run(s), ${flagged} flagged`);
process.exit(flagged ? 1 : 0);
