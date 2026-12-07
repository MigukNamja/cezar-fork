/**
 * The model a pi session is really on, and the check that makes cezar's pick the one that runs (#21).
 *
 * pi applies `--model`, then a pi extension can move the session on `session_start` — pi's own
 * advisor forces the executor it is configured with there — and nothing tells cezar. The runner
 * reads the first `get_state`, which pi answers before it is given a prompt, and switches the
 * session back before a single token is spent.
 */

/** The levels pi accepts after the `/`; a `:`-suffix outside this set belongs to the model id. */
export const PI_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'off'] as const;

/** `provider/model[:thinking]`, as `--model` takes it. */
export interface PiModelRequest {
  provider: string;
  modelId: string;
  thinking: string | undefined;
}

/** The model a pi `get_state` answer names. */
export interface ReportedPiModel {
  provider: string | undefined;
  modelId: string;
}

/**
 * What `--model` asked for, or undefined when the string is not `provider/model[:thinking]`.
 *
 * Only the first `/` splits and only a whitelisted suffix is a level, because the model id itself
 * can carry both: `splash/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M` is one quantised id, not a
 * provider, a model and a thinking level.
 */
export function parseRequestedPiModel(model: string): PiModelRequest | undefined {
  const slash = model.indexOf('/');
  if (slash <= 0) return undefined;
  const provider = model.slice(0, slash).trim();
  const rest = model.slice(slash + 1).trim();
  const colon = rest.lastIndexOf(':');
  const suffix = colon > 0 ? rest.slice(colon + 1).toLowerCase() : undefined;
  if (suffix === undefined || !(PI_THINKING_LEVELS as readonly string[]).includes(suffix)) {
    return provider && rest ? { provider, modelId: rest, thinking: undefined } : undefined;
  }
  return { provider, modelId: rest.slice(0, colon), thinking: suffix };
}

/** The model in a pi `get_state` answer's `data`, or undefined when the answer names none. */
export function reportedPiModel(state: unknown): ReportedPiModel | undefined {
  const model = record(record(state)?.model);
  const modelId = text(model?.id);
  if (!modelId) return undefined;
  const provider = text(model?.provider);
  return provider ? { provider, modelId } : { provider: undefined, modelId };
}

/** Does pi name the model cezar asked for? A reported id without a provider still has to match on id. */
export function piModelsAgree(reported: ReportedPiModel, requested: PiModelRequest): boolean {
  if (reported.modelId !== requested.modelId) return false;
  return reported.provider === undefined || reported.provider === requested.provider;
}

/** `provider/modelId`, written the way pi writes its own `model.id`. */
export function formatPiModel(reported: ReportedPiModel): string {
  return reported.provider ? `${reported.provider}/${reported.modelId}` : reported.modelId;
}

/** Where the runner is in the check: `state` waits for pi's answer, then the model is enforced. */
export type PiModelGatePhase = 'state' | 'correcting' | 'verifying' | 'done';

export interface PiModelGate {
  requested: PiModelRequest;
  /** `--thinking` when the spawn carries one, else the `:level` the model string named. */
  thinking: string | undefined;
  phase: PiModelGatePhase;
  failure: Error | undefined;
}

/** The check for a spawn, or undefined when nothing named a model to enforce. */
export function createPiModelGate(spec: { model?: string; reasoningEffort?: string }): PiModelGate | undefined {
  const requested = spec.model ? parseRequestedPiModel(spec.model) : undefined;
  if (!requested) return undefined;
  return { requested, thinking: spec.reasoningEffort ?? requested.thinking, phase: 'state', failure: undefined };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}