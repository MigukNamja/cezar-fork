interface RollupStep {
  kind: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

interface RunUsageTotals {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

const sum = (steps: RollupStep[], key: keyof RunUsageTotals): number => steps.reduce((n, s) => n + (s[key] ?? 0), 0);

export function rollUpDirectionalUsage(steps: RollupStep[]): RunUsageTotals {
  const counted = steps.filter((s) => s.kind === 'agent' && s.inputTokens !== undefined && s.outputTokens !== undefined);
  if (counted.length === 0) {
    return { inputTokens: undefined, outputTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined };
  }
  const split = counted.every((s) => s.cacheReadTokens !== undefined && s.cacheWriteTokens !== undefined);
  return {
    inputTokens: sum(counted, 'inputTokens'),
    outputTokens: sum(counted, 'outputTokens'),
    cacheReadTokens: split ? sum(counted, 'cacheReadTokens') : undefined,
    cacheWriteTokens: split ? sum(counted, 'cacheWriteTokens') : undefined,
  };
}
