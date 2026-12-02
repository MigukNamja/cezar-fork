import { inputCacheSplit, runUsagePartialReason, type UsageStepLike } from '@open-mercato/cezar-api-client'
import { compactTokens } from '@/lib/format'
import { cn } from '@/lib/utils'

interface DirectionalUsageProps {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /** Why the totals are a lower bound; absent when they are complete. */
  partialReason?: string
  /** Compact prose (`IN … · OUT …`) or the desktop table's denser (`… / …`) form. */
  variant?: 'compact' | 'table'
  /** Historical compact surfaces disappear when neither direction was persisted. */
  omitWhenUnknown?: boolean
  className?: string
}

function exactTokens(value: number | undefined): string {
  return value === undefined ? 'unknown' : new Intl.NumberFormat().format(value)
}

export interface UsageBreakdown {
  cacheReadTokens?: number
  cacheWriteTokens?: number
  partialReason?: string
}

export function directionalUsageLabel(inputTokens?: number, outputTokens?: number, extra: UsageBreakdown = {}): string {
  const split = inputCacheSplit(inputTokens, extra.cacheReadTokens, extra.cacheWriteTokens)
  const detail = split
    ? ` (IN ${compactTokens(split.total)} = ${compactTokens(split.fresh)} fresh + ${compactTokens(split.cacheRead)} cache read + ${compactTokens(split.cacheWrite)} cache write)`
    : inputTokens !== undefined
      ? ' (cache breakdown unavailable)'
      : ''
  const partial = extra.partialReason ? `; partial: ${extra.partialReason}` : ''
  return `Input tokens (including cache reads and writes): ${exactTokens(inputTokens)}${detail}; output tokens: ${exactTokens(outputTokens)}${partial}`
}

interface UsageRunLike extends UsageBreakdown {
  status: string
  steps?: UsageStepLike[]
  inputTokens?: number
  outputTokens?: number
}

/** Props for a run's `DirectionalUsage`: the stored totals plus what is derived at read time. */
export function runDirectionalUsage(run: UsageRunLike): Pick<DirectionalUsageProps, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'partialReason'> {
  const partialReason = run.inputTokens === undefined && run.outputTokens === undefined ? undefined : runUsagePartialReason(run)
  return {
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    cacheReadTokens: run.cacheReadTokens,
    cacheWriteTokens: run.cacheWriteTokens,
    ...(partialReason ? { partialReason } : {}),
  }
}

export function directionalUsageText(
  inputTokens?: number,
  outputTokens?: number,
  variant: 'compact' | 'table' = 'compact',
): string {
  const input = inputTokens === undefined ? '—' : compactTokens(inputTokens)
  const output = outputTokens === undefined ? '—' : compactTokens(outputTokens)
  return variant === 'table' ? `${input} / ${output}` : `IN ${input} · OUT ${output}`
}

/** One honest input/output rendering shared by header, table, cards, quick lists, and variants. */
export function DirectionalUsage({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
  partialReason,
  variant = 'compact',
  omitWhenUnknown = true,
  className,
}: DirectionalUsageProps) {
  if (omitWhenUnknown && inputTokens === undefined && outputTokens === undefined) return null

  const label = directionalUsageLabel(inputTokens, outputTokens, { cacheReadTokens, cacheWriteTokens, partialReason })
  return (
    <span
      data-slot="directional-usage"
      aria-label={label}
      title={label}
      className={cn('font-mono tabular-nums', className)}
    >
      {directionalUsageText(inputTokens, outputTokens, variant)}{partialReason ? '+' : ''}
    </span>
  )
}
