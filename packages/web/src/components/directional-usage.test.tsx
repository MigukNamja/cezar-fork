import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { DirectionalUsage, directionalUsageLabel, directionalUsageText, runDirectionalUsage } from './directional-usage'

describe('DirectionalUsage', () => {
  it('uses the same compact direction order and an expanded accessible label', () => {
    render(<DirectionalUsage inputTokens={184_700} outputTokens={2_400} />)
    expect(screen.getByText('IN 184.7k · OUT 2.4k').getAttribute('aria-label')).toBe(
      'Input tokens (including cache reads and writes): 184,700 (cache breakdown unavailable); output tokens: 2,400',
    )
  })

  it('shows one known side honestly and omits an entirely unknown compact value', () => {
    expect(directionalUsageText(184_700, undefined)).toBe('IN 184.7k · OUT —')
    const { container } = render(<DirectionalUsage />)
    expect(container.innerHTML).toBe('')
  })

  it('keeps both table placeholders when requested', () => {
    render(<DirectionalUsage variant="table" omitWhenUnknown={false} />)
    expect(screen.getByText('— / —').getAttribute('aria-label')).toBe(
      'Input tokens (including cache reads and writes): unknown; output tokens: unknown',
    )
  })

  it('shows the fresh, cache read and cache write parts in the IN tooltip', () => {
    expect(directionalUsageLabel(788_040, 100, { cacheReadTokens: 770_000, cacheWriteTokens: 18_000 })).toContain(
      'IN 788.0k = 40 fresh + 770.0k cache read + 18.0k cache write',
    )
  })

  it('marks a partial total with its reason and a plus', () => {
    render(<DirectionalUsage inputTokens={10} outputTokens={2} partialReason="1 turn started but never completed" />)
    const el = screen.getByText('IN 10 · OUT 2+')
    expect(el.getAttribute('title')).toContain('partial: 1 turn started but never completed')
  })

  it('derives partial at read time from the steps and run status', () => {
    const step = { kind: 'agent' as const, iterations: 1, inputTokens: 5, usageTurnsStarted: 2, usageTurnsRecorded: 1 }
    expect(runDirectionalUsage({ status: 'done', inputTokens: 5, outputTokens: 1, steps: [step] }).partialReason).toBe(
      '1 turn started but never completed',
    )
    expect(runDirectionalUsage({ status: 'running', inputTokens: 5, outputTokens: 1, steps: [] }).partialReason).toBe(
      'the run has not settled yet',
    )
    expect(runDirectionalUsage({ status: 'done', inputTokens: 5, outputTokens: 1, steps: [{ ...step, usageTurnsStarted: 1 }] }).partialReason).toBeUndefined()
    expect(runDirectionalUsage({ status: 'running', steps: [] }).partialReason).toBeUndefined()
  })
})
