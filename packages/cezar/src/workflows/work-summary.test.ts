import { describe, expect, it } from 'vitest';
import { stepWorkSummary } from './run.ts';

/**
 * The nudge prompt must tell the model what work it has already done, so it does not have to
 * re-reason about its own actions from the resumed session context. The summary is built from
 * the step's own event log — tool-call IDs are the unit, so a call counted once is one call even
 * if its frames repeat. Read-only: the nudge must not invent work the log does not show.
 */
describe('stepWorkSummary', () => {
  it('counts unique tool-call IDs from the event log', () => {
    const events = [
      { type: 'tool-call', stepId: 'step-1', id: 'call-1' },
      { type: 'tool-call', stepId: 'step-1', id: 'call-2' },
      { type: 'tool-call', stepId: 'step-1', id: 'call-3' },
    ];
    expect(stepWorkSummary(events, 'step-1')).toBe(
      'You ran 3 tool calls, but never emitted a verdict marker.',
    );
  });

  it('deduplicates by tool-call ID', () => {
    const events = [
      { type: 'tool-call', stepId: 'step-1', id: 'call-1' },
      { type: 'tool-call', stepId: 'step-1', id: 'call-1' },
      { type: 'tool-call', stepId: 'step-1', id: 'call-2' },
    ];
    expect(stepWorkSummary(events, 'step-1')).toBe(
      'You ran 2 tool calls, but never emitted a verdict marker.',
    );
  });

  it('returns empty string when there are no tool calls', () => {
    const events = [
      { type: 'text', stepId: 'step-1', text: 'Hello' },
      { type: 'tool-result', stepId: 'step-1', toolCallId: 'call-1' },
    ];
    expect(stepWorkSummary(events, 'step-1')).toBe('');
  });

  it('scopes to the requested step', () => {
    const events = [
      { type: 'tool-call', stepId: 'step-1', id: 'call-1' },
      { type: 'tool-call', stepId: 'step-2', id: 'call-2' },
      { type: 'tool-call', stepId: 'step-2', id: 'call-3' },
    ];
    expect(stepWorkSummary(events, 'step-1')).toBe(
      'You ran 1 tool calls, but never emitted a verdict marker.',
    );
    expect(stepWorkSummary(events, 'step-2')).toBe(
      'You ran 2 tool calls, but never emitted a verdict marker.',
    );
  });

  it('ignores events without a stepId', () => {
    const events = [
      { type: 'tool-call', id: 'call-1' },
      { type: 'tool-call', stepId: 'step-1', id: 'call-2' },
    ];
    expect(stepWorkSummary(events, 'step-1')).toBe(
      'You ran 1 tool calls, but never emitted a verdict marker.',
    );
  });

  it('ignores non-tool-call events', () => {
    const events = [
      { type: 'text', stepId: 'step-1', text: 'Hello' },
      { type: 'tool-result', stepId: 'step-1', toolCallId: 'call-1' },
      { type: 'tool-call', stepId: 'step-1', id: 'call-2' },
    ];
    expect(stepWorkSummary(events, 'step-1')).toBe(
      'You ran 1 tool calls, but never emitted a verdict marker.',
    );
  });

  it('handles tool-call events without an id', () => {
    const events = [
      { type: 'tool-call', stepId: 'step-1' },
      { type: 'tool-call', stepId: 'step-1', id: 'call-1' },
    ];
    expect(stepWorkSummary(events, 'step-1')).toBe(
      'You ran 1 tool calls, but never emitted a verdict marker.',
    );
  });

  it('returns empty string for an empty event log', () => {
    expect(stepWorkSummary([], 'step-1')).toBe('');
  });
});