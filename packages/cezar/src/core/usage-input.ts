import type { TokenUsage } from './ui-events.js';

export function inputWithCache(usage: TokenUsage): number {
  const cache = (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  if (cache <= 0) return usage.input;
  const cacheIsSeparate = usage.total >= usage.input + usage.output + cache;
  return cacheIsSeparate ? usage.input + cache : usage.input;
}

export function cacheParts(usage: TokenUsage): { cacheRead: number; cacheWrite: number } | undefined {
  if (usage.cacheRead === undefined && usage.cacheWrite === undefined) return undefined;
  return { cacheRead: usage.cacheRead ?? 0, cacheWrite: usage.cacheWrite ?? 0 };
}
