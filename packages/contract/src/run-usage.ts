export interface UsageStepLike {
  kind: 'agent' | 'check';
  iterations: number;
  inputTokens?: number;
  usageInvocationsStarted?: number;
  usageInvocationsObserved?: number;
  usageTurnsStarted?: number;
  usageTurnsRecorded?: number;
}

const LIVE_STATUSES = new Set(['queued', 'running', 'waiting']);

export function runUsagePartialReason(run: { status: string; steps?: UsageStepLike[] }): string | undefined {
  const reasons: string[] = [];
  if (LIVE_STATUSES.has(run.status)) reasons.push('the run has not settled yet');
  const started = (run.steps ?? []).filter((s) => s.kind === 'agent' && s.iterations > 0);
  const lost = started.reduce((n, s) => n + Math.max(0, (s.usageTurnsStarted ?? 0) - (s.usageTurnsRecorded ?? 0)), 0);
  if (lost > 0) reasons.push(`${lost} turn${lost === 1 ? '' : 's'} started but never completed`);
  const silent = started.some((s) => s.inputTokens === undefined);
  if (silent && started.some((s) => s.inputTokens !== undefined)) reasons.push('a step reported no usage');
  return reasons.length > 0 ? reasons.join('; ') : undefined;
}

export interface CacheSplit {
  total: number;
  fresh: number;
  cacheRead: number;
  cacheWrite: number;
}

export function inputCacheSplit(total?: number, cacheRead?: number, cacheWrite?: number): CacheSplit | undefined {
  if (total === undefined || cacheRead === undefined || cacheWrite === undefined) return undefined;
  return { total, fresh: Math.max(0, total - cacheRead - cacheWrite), cacheRead, cacheWrite };
}
