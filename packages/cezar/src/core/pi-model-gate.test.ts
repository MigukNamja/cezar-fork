import { describe, expect, it } from 'vitest';

import {
  createPiModelGate, formatPiModel, parseRequestedPiModel, piModelsAgree, reportedPiModel,
} from './pi-model-gate.js';

/**
 * The model a pi session runs (#21). A run of 2026-12-07 recorded `anthropic/claude-sonnet-5-5`
 * and ran every step as `splash/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M`, because pi's advisor
 * extension called `pi.setModel()` on `session_start` after `--model` had been honoured. These
 * lock the reading of both ends of that divergence: what cezar asked for, and what pi answered.
 */

const ANSWERED_WITH_QWEN = {
  type: 'response',
  command: 'get_state',
  success: true,
  data: {
    sessionId: 's-1',
    model: { provider: 'splash', id: 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M' },
    thinkingLevel: 'medium',
  },
};

describe('reading what --model asked for', () => {
  it('splits a provider from a model id at the first slash', () => {
    expect(parseRequestedPiModel('anthropic/claude-sonnet-5-5')).toEqual({
      provider: 'anthropic', modelId: 'claude-sonnet-5-5', thinking: undefined,
    });
  });

  it('does not read a quantised GGUF id as a provider plus a thinking level', () => {
    expect(parseRequestedPiModel('splash/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M')).toEqual({
      provider: 'splash', modelId: 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M', thinking: undefined,
    });
    expect(parseRequestedPiModel('tensorx/deepseek/deepseek-v4.1-flash-1017')).toEqual({
      provider: 'tensorx', modelId: 'deepseek/deepseek-v4.1-flash-1017', thinking: undefined,
    });
  });

  it('reads a whitelisted level as the thinking level, not as part of the id', () => {
    expect(parseRequestedPiModel('anthropic/claude-opus-5-5:high')).toEqual({
      provider: 'anthropic', modelId: 'claude-opus-5-5', thinking: 'high',
    });
  });

  it('reads nothing out of an id that is not provider/model', () => {
    expect(parseRequestedPiModel('claude-sonnet-5-5')).toBeUndefined();
    expect(parseRequestedPiModel('/claude-sonnet-5-5')).toBeUndefined();
    expect(parseRequestedPiModel('anthropic/')).toBeUndefined();
  });
});

describe('reading what pi says it is running', () => {
  it('takes the model out of a get_state answer', () => {
    expect(reportedPiModel(ANSWERED_WITH_QWEN.data)).toEqual({
      provider: 'splash', modelId: 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M',
    });
  });

  it('reads no model out of an answer that names none — the mock CLI, an older pi', () => {
    expect(reportedPiModel({ sessionId: 's' })).toBeUndefined();
    expect(reportedPiModel(undefined)).toBeUndefined();
    expect(reportedPiModel('nonsense')).toBeUndefined();
  });

  it('names a model back in the words pi uses', () => {
    expect(formatPiModel(reportedPiModel(ANSWERED_WITH_QWEN.data)!)).toBe('splash/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M');
    expect(formatPiModel({ provider: undefined, modelId: 'claude-sonnet-5-5' })).toBe('claude-sonnet-5-5');
  });
});

describe('the divergence #21 was about', () => {
  const requested = parseRequestedPiModel('anthropic/claude-sonnet-5-5')!;
  const answered = reportedPiModel(ANSWERED_WITH_QWEN.data)!;

  it('is a mismatch, not a match — a recorded model and a run model that differ must not agree', () => {
    expect(piModelsAgree(answered, requested)).toBe(false);
  });

  it('agrees when pi names the model asked for, with or without a provider', () => {
    expect(piModelsAgree({ provider: 'anthropic', modelId: 'claude-sonnet-5-5' }, requested)).toBe(true);
    expect(piModelsAgree({ provider: undefined, modelId: 'claude-sonnet-5-5' }, requested)).toBe(true);
  });

  it('does not agree across providers that share a model id', () => {
    expect(piModelsAgree({ provider: 'greenpt', modelId: 'claude-sonnet-5-5' }, requested)).toBe(false);
  });
});

describe('the gate a spawn gets', () => {
  it('starts on pi\'s own answer, before any prompt is written', () => {
    expect(createPiModelGate({ model: 'anthropic/claude-sonnet-5-5' })).toEqual({
      requested: { provider: 'anthropic', modelId: 'claude-sonnet-5-5', thinking: undefined },
      thinking: undefined,
      phase: 'state',
      failure: undefined,
    });
  });

  it('carries the spawn\'s thinking level, falling back to the one the model string named', () => {
    expect(createPiModelGate({ model: 'anthropic/claude-opus-5-5:high', reasoningEffort: 'xhigh' })?.thinking).toBe('xhigh');
    expect(createPiModelGate({ model: 'anthropic/claude-opus-5-5:high' })?.thinking).toBe('high');
    expect(createPiModelGate({ model: 'anthropic/claude-opus-5-5' })?.thinking).toBeUndefined();
  });

  it('is absent when the spawn named no model, so nothing else about the runner changes', () => {
    expect(createPiModelGate({ reasoningEffort: 'high' })).toBeUndefined();
    expect(createPiModelGate({ model: 'claude-sonnet-5-5' })).toBeUndefined();
  });
});