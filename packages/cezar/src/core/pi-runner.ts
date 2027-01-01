import { spawn as nodeSpawn, spawnSync } from './process-launch.ts';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { disclaimedCommand } from './disclaim-spawn.ts';
import { spawnableCommand } from './windows-shim.ts';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve as resolvePath } from 'node:path';
import type {
  AgentEvent,
  AgentRunResult,
  AgentRunSpec,
  AgentRunner,
  AgentSession,
  AgentToolCallRecord,
  ContentBlock,
  SessionOptions,
} from './agent-runner.js';
import { assertReasoningEffortSupported, isSignalTerminationExit, trackChildExit } from './agent-runner.js';
import { holdForOwnShutdown, ownShutdownExitMessage, ownSignalBehindExit } from './process-signals.ts';
import { parseModelIdentity } from './model-identity.js';
import {
  createPiModelGate, formatPiModel, reportedPiModel, piModelsAgree,
  type PiModelGate,
} from './pi-model-gate.js';
import { buildChildEnv, isTruthy } from './agent-env.js';
import { readNdjson } from './ndjson.js';
import { assistantFailure, createPiUiState, mapPiRpcMessage, piTurnStarted } from './pi-ui-mapper.js';
import { V1TextCoalescer } from './v1-text-coalescer.js';
import { armInactivityDeadline, inactivityTimeoutMessage } from './inactivity-deadline.ts';

const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const KILL_GRACE_MS = 10_000;
const AUTO_END_DELAY_MS = 250;
/** How long a spawn gets to answer `get_state` before the model check gives up on it (#21). */
const MODEL_GATE_TIMEOUT_MS = 30_000;
/** How long a switch pi accepted gets to show up in the next `get_state` before the run stops (#21). */
const MODEL_GATE_CONFIRM_MS = 10_000;
/** The RPC id the model gate switches on, so its answer is not read as the engine's (#21). */
const MODEL_GATE_SET_MODEL_ID = 'cezar-gate-model';

export interface PiRunnerOptions {
  /** Override the binary name/path; defaults to `pi` on PATH (`CEZ_PI_BIN`). */
  bin?: string;
  /** Inactivity timeout for a run (ms); per-spec `timeoutMs` still wins. */
  timeoutMs?: number;
}

/**
 * Persistent subprocess adapter for pi's documented RPC mode.
 *
 * Contract: https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/rpc.md
 * Pi has its own command/event vocabulary; it is not Claude stream-json.
 */
export class PiRunner implements AgentRunner {
  readonly backend = 'pi' as const;
  private readonly bin: string;
  private readonly timeoutMs: number;
  private lastSession: AgentSession | null = null;

  constructor(opts: PiRunnerOptions = {}) {
    this.bin = opts.bin ?? process.env.CEZ_PI_BIN ?? (process.env.CEZ_DRY_RUN === '1' ? mockPiPath() : 'pi');
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  run(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void): Promise<AgentRunResult> {
    return this.startSession(spec, onEvent, { autoEndAfterFirstTurn: true }).result;
  }

  async interrupt(): Promise<void> {
    this.lastSession?.interrupt();
  }

  startSession(
    spec: AgentRunSpec,
    onEvent?: (event: AgentEvent) => void,
    opts: SessionOptions = {},
  ): AgentSession {
    assertReasoningEffortSupported('pi', spec.reasoningEffort);
    const env = buildChildEnv({ backend: this.backend, extraEnv: spec.env });
    const [file, argv] = disclaimedCommand(this.bin, buildPiArgs(spec, { sessionIdFlag: piSupportsSessionId(this.bin, env) }), env);
    const child = nodeSpawn(file, argv, { cwd: spec.cwd, env });
    // EPIPE from a write racing the child's exit arrives as an async 'error' (acfb01e4).
    child.stdin.on('error', () => {});
    let open = true;
    let settled = true;
    // #2313: a failed model call is held until pi's own auto-retry resolves — emitting on the
    // first error makes the caller interrupt the session, aborting pi's backoff sleep.
    let heldFailure: string | undefined;
    let timedOut = false;
    // A SIGTERM cezar sent (end watchdog, interrupt) comes back as exit 143 — not an agent failure (#703).
    let terminatedByCezar = false;
    const startedAt = Date.now();
    let autoEndTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let hardKillTimer: NodeJS.Timeout | undefined;
    const hasExited = trackChildExit(child);
    child.once('exit', () => {
      open = false;
    });
    let piUi = createPiUiState();
    const textChunks: string[] = [];
    // Pi streams one assistant message at a time, without a stable message id.
    // Keep v1 whole-message (including for redaction); v2 still streams deltas.
    const textCoalescer = new V1TextCoalescer((text) => {
      textChunks.push(text);
      onEvent?.({ type: 'text', text });
    });
    const toolCalls: AgentToolCallRecord[] = [];
    let sessionId = spec.sessionId;
    let tokensUsed = 0;
    let spawnError: Error | null = null;
    const stderr: string[] = [];

    child.on('error', (error: NodeJS.ErrnoException) => {
      spawnError = wrapSpawnError(error, this.bin);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => stderr.push(chunk));

    const emitUi = (value: unknown): void => {
      const mapped = mapPiRpcMessage(value, piUi);
      piUi = mapped.state;
      for (const event of mapped.events) opts.onUiEvent?.(event);
    };
    const write = (command: Record<string, unknown>): boolean => {
      if (!open || !child.stdin.writable) return false;
      try {
        child.stdin.write(`${JSON.stringify(command)}\n`);
        return true;
      } catch {
        return false;
      }
    };
    // Mid-session model switches (#21): one pending request per RPC id, resolved by the read loop
    // from pi's `set_model` response (success = the Model object, failure = its error string).
    let setModelSeq = 0;
    const pendingSetModels = new Map<string, (result: { model: string } | { error: string }) => void>();
    const resolveAllSetModels = (error: string): void => {
      for (const [id, resolve] of pendingSetModels) {
        pendingSetModels.delete(id);
        resolve({ error });
      }
    };
    const setModel = (model: string): Promise<{ model: string } | { error: string }> => {
      const identity = parseModelIdentity(model);
      if (!identity) return Promise.resolve({ error: `cannot switch pi to '${model}' — expected provider/model` });
      if (!open) return Promise.resolve({ error: 'the pi session is closed' });
      const id = `cezar-set-model-${++setModelSeq}`;
      return new Promise((resolve) => {
        pendingSetModels.set(id, resolve);
        const guard = setTimeout(() => resolveAllSetModels(`pi did not answer the model switch to ${model}`), KILL_GRACE_MS);
        guard.unref?.();
        if (!write({ id, type: 'set_model', provider: identity.provider, modelId: identity.model })) {
          clearTimeout(guard);
          pendingSetModels.delete(id);
          resolve({ error: 'the pi session is closed' });
        }
      });
    };
    child.on('exit', () => resolveAllSetModels('the pi session exited'));
    const sendMessage = (content: ContentBlock[]): boolean => {
      const { message, images } = toPiPrompt(content);
      if (autoEndTimer) {
        clearTimeout(autoEndTimer);
        autoEndTimer = undefined;
      }
      if (
        !write({
          type: 'prompt',
          message,
          ...(images.length > 0 ? { images } : {}),
          ...(!settled ? { streamingBehavior: 'steer' } : {}),
        })
      ) {
        return false;
      }
      const mapped = piTurnStarted(piUi);
      piUi = mapped.state;
      for (const event of mapped.events) opts.onUiEvent?.(event);
      settled = false;
      return true;
    };
    const end = (): void => {
      if (!open) return;
      open = false;
      child.stdin.end();
      killTimer = setTimeout(() => {
        if (child.exitCode != null) return;
        terminatedByCezar = true;
        child.kill('SIGTERM');
      }, KILL_GRACE_MS);
      killTimer.unref?.();
    };
    const interrupt = (): void => {
      if (!open) return;
      write({ type: 'abort' });
      open = false;
      terminatedByCezar = true;
      child.kill('SIGTERM');
    };
    const hardStop = (): void => {
      interrupt();
      if (hardKillTimer || hasExited()) return;
      hardKillTimer = setTimeout(() => {
        if (!hasExited()) child.kill('SIGKILL');
      }, KILL_GRACE_MS);
      hardKillTimer.unref?.();
    };

    const firstPrompt: ContentBlock[] = [
      ...(spec.images ?? []),
      {
        type: 'text',
        text: spec.userPrompt,
      },
    ];
    // #21: a pi extension can move the session on `session_start`, after `--model` was honoured and
    // before a token is spent — so the first prompt waits for pi to name the model it is on.
    const modelGate = createPiModelGate({ model: spec.model, reasoningEffort: spec.reasoningEffort });
    let modelGateTimer: NodeJS.Timeout | undefined;
    const settleModelGate = (): void => {
      if (modelGateTimer) clearTimeout(modelGateTimer);
      modelGateTimer = undefined;
      if (modelGate) modelGate.phase = 'done';
    };
    // The inactivity deadline is refreshed by every line, so it bounds no handshake (#21).
    const armModelGate = (ms: number, giveUp: () => void): void => {
      if (modelGateTimer) clearTimeout(modelGateTimer);
      modelGateTimer = setTimeout(giveUp, ms);
      modelGateTimer.unref?.();
    };
    if (modelGate) {
      armModelGate(MODEL_GATE_TIMEOUT_MS, () => {
        modelGateTimer = undefined;
        onEvent?.({
          type: 'note',
          message: `pi did not answer get_state within ${MODEL_GATE_TIMEOUT_MS / 1000}s — "${spec.model}" could not be checked`,
        });
        modelGate.phase = 'done';
        sendMessage(firstPrompt);
      });
    }
    write({ id: 'cezar-state', type: 'get_state' });
    if (!modelGate) sendMessage(firstPrompt);

    const limitMs = spec.timeoutMs ?? this.timeoutMs;
    const deadline = armInactivityDeadline(limitMs, () => {
      timedOut = true;
      interrupt();
    });

    const result = (async (): Promise<AgentRunResult> => {
      try {
        for await (const line of readNdjson(child.stdout)) {
          deadline.touch();
          let value: unknown;
          try {
            value = JSON.parse(line);
          } catch {
            onEvent?.({ type: 'note', message: `pi: skipped unparseable RPC line: ${truncate(line)}` });
            continue;
          }
          const state = piStateAnswer(value);
          if (state) {
            const discovered = string(state.sessionId);
            if (discovered && discovered !== sessionId) {
              sessionId = discovered;
              onEvent?.({ type: 'session', sessionId: discovered });
            }
          }
          // #21: held while the gate decides — mapping it would record a model that never runs.
          const held = modelGate !== undefined && modelGate.phase === 'state' && state !== undefined;
          if (!held) emitUi(value);
          if (!isRecord(value)) continue;

          if (value.type === 'response' && value.command === 'set_model' && modelGate?.phase === 'correcting'
            && value.id === MODEL_GATE_SET_MODEL_ID) {
            // #21: only a switch pi accepted earns the confirming get_state the record then reads.
            if (value.success === true) {
              modelGate.phase = 'verifying';
              if (modelGate.thinking) write({ id: 'cezar-gate-thinking', type: 'set_thinking_level', level: modelGate.thinking });
              write({ id: 'cezar-gate-verify', type: 'get_state' });
            } else {
              modelGate.phase = 'done';
              settleModelGate();
              modelGate.failure = new Error(
                `pi refused "${spec.model}" — ${rpcError(value)}. The run stops rather than carry on another model`,
              );
              hardStop();
            }
          } else if (value.type === 'response' && value.command === 'set_model') {
            // The engine's mid-session switch (#21), answered by pi with the new Model object or
            // an error string. Resolving the matching pending request is the whole handling.
            const key = typeof value.id === 'string' && pendingSetModels.has(value.id)
              ? value.id
              : [...pendingSetModels.keys()][0];
            const pending = key === undefined ? undefined : pendingSetModels.get(key);
            pendingSetModels.delete(key ?? '');
            if (!pending) continue;
            if (value.success === true && isRecord(value.data)) {
              const provider = string(value.data.provider);
              const id = string(value.data.id);
              pending({ model: provider && id ? `${provider}/${id}` : id ?? '' });
            } else {
              pending({ error: rpcError(value) });
            }
          } else if (state !== undefined && modelGate !== undefined && modelGate.phase !== 'done') {
            const outcome = enforceRequestedModel(modelGate, state, {
              requested: spec.model ?? '',
              write,
              onPrompt: () => sendMessage(firstPrompt),
              onNote: (message) => onEvent?.({ type: 'note', message }),
            });
            if (outcome.failed) {
              modelGate.failure = outcome.failed;
              settleModelGate();
              hardStop();
            } else if (outcome.released === true) {
              settleModelGate();
              // The gate settled on the model pi is already on, so a held answer is now the truth.
              if (held) emitUi(value);
            } else if (held) {
              armModelGate(MODEL_GATE_CONFIRM_MS, () => {
                modelGateTimer = undefined;
                modelGate.phase = 'done';
                modelGate.failure = new Error(`pi did not confirm the switch to "${spec.model}". The run stops rather than carry on another model`);
                hardStop();
              });
            }
          } else if (value.type === 'response' && value.success === false) {
            onEvent?.({ type: 'error', message: rpcError(value) });
          } else if (value.type === 'message_update' && isRecord(value.assistantMessageEvent)) {
            const update = value.assistantMessageEvent;
            if (update.type === 'text_delta' && typeof update.delta === 'string') {
              textCoalescer.append(undefined, update.delta);
            }
          } else if (value.type === 'message_end' && isRecord(value.message) && value.message.role === 'assistant') {
            // Pi's assistant snapshots can split one logical message across text content parts.
            // Keep those bytes adjacent: control markers may land on opposite sides of a part
            // boundary just as they can across text_delta frames.
            textCoalescer.complete(undefined, assistantMessageText(value.message.content));
            const failure = assistantFailure(value.message);
            if (failure) heldFailure = failure.message;
            const usage = usageValues(value.message.usage);
            if (usage) {
              tokensUsed += usage.weighted;
              onEvent?.({ type: 'token-usage', tokensUsed });
              if (usage.cost !== undefined && usage.cost >= 0) onEvent?.({ type: 'cost', usd: usage.cost });
            }
          } else if (value.type === 'entry_appended') {
            const advisor = advisorUsageEvent(value.entry);
            if (advisor) onEvent?.(advisor);
          } else if (value.type === 'tool_execution_start') {
            const id = string(value.toolCallId);
            const name = string(value.toolName);
            if (id && name) {
              toolCalls.push({ id, name, input: value.args });
              onEvent?.({ type: 'tool-call', id, tool: name, input: value.args });
            }
          } else if (value.type === 'tool_execution_end') {
            const id = string(value.toolCallId);
            if (id) {
              onEvent?.({
                type: 'tool-result',
                toolCallId: id,
                result: contentText(isRecord(value.result) ? value.result.content : undefined) ?? '',
                isError: value.isError === true,
              });
              emitImages(isRecord(value.result) ? value.result.content : undefined, onEvent);
            }
          } else if (value.type === 'agent_settled') {
            textCoalescer.flush();
            settled = true;
            // #2313: an exhausted retry ends at agent_settled (pi emits no auto_retry_end for it),
            // so the held failure is pi's final word on the turn.
            if (heldFailure !== undefined) {
              const message = heldFailure;
              heldFailure = undefined;
              onEvent?.({ type: 'error', message });
            }
            onEvent?.({ type: 'turn-end' });
            if (opts.autoEndAfterFirstTurn && open && !autoEndTimer) {
              autoEndTimer = setTimeout(end, AUTO_END_DELAY_MS);
              autoEndTimer.unref?.();
            }
          } else if (value.type === 'auto_retry_end') {
            heldFailure = undefined;
            if (value.success === false) {
              onEvent?.({ type: 'error', message: string(value.finalError) ?? 'pi gave up retrying the model call' });
            }
          } else if (value.type === 'extension_error') {
            onEvent?.({ type: 'note', message: string(value.error) ?? 'pi extension error' });
          }
        }
      } finally {
        deadline.clear();
        settleModelGate();
        if (autoEndTimer) clearTimeout(autoEndTimer);
        if (killTimer) clearTimeout(killTimer);
        if (hardKillTimer) clearTimeout(hardKillTimer);
        open = false;
        // EOF, abort and timeout may leave a message without message_end.
        textCoalescer.flush();
        // #2313: a session that ended before pi's retry resolved still owes its failure.
        if (heldFailure !== undefined) {
          const message = heldFailure;
          heldFailure = undefined;
          onEvent?.({ type: 'error', message });
        }
      }

      const exitCode = await waitForExit(child);
      if (spawnError) throw spawnError;
      // Before the exit code: a gate failure is killed by its own hardStop, and "exited with code
      // 143" would otherwise say nothing about the model the run refused to run on.
      if (modelGate?.failure) {
        onEvent?.({ type: 'error', message: modelGate.failure.message });
        throw modelGate.failure;
      }
      if (timedOut) {
        const message = inactivityTimeoutMessage('pi CLI', limitMs, deadline.expiredBy);
        onEvent?.({ type: 'error', message });
        onEvent?.({ type: 'done' });
        return { text: textChunks.join('\n').trim(), toolCalls, tokensUsed, sessionId };
      }
      if (terminatedByCezar && isSignalTerminationExit(exitCode)) {
        onEvent?.({ type: 'note', message: `pi CLI did not exit on its own after close; terminated by cezar (code ${exitCode})` });
        opts.onUiEvent?.({ type: 'session.ended', reason: settled ? piUi.stopReason : 'cancelled' });
        onEvent?.({ type: 'done' });
        return { text: textChunks.join('\n').trim(), toolCalls, tokensUsed, sessionId };
      }
      // The signal reached cezar too (unit stop, Ctrl-C): its shutdown, not a crash (telemetry 3ac6bbe3).
      const ownSignal = terminatedByCezar ? undefined : await ownSignalBehindExit(exitCode, startedAt);
      if (ownSignal) {
        await holdForOwnShutdown();
        const message = ownShutdownExitMessage('pi CLI', ownSignal, exitCode!);
        onEvent?.({ type: 'error', message });
        throw new Error(message);
      }
      if (exitCode !== 0 && exitCode !== null) {
        const detail = stderr.join('').trim().split('\n').slice(-3).join(' | ');
        const message = `pi CLI exited with code ${exitCode}${detail ? ` — ${detail}` : ''}`;
        onEvent?.({ type: 'error', message });
        throw new Error(message);
      }
      if (!settled) onEvent?.({ type: 'note', message: 'pi RPC session ended before agent_settled' });
      if (tokensUsed === 0) onEvent?.({ type: 'note', message: 'token usage not reported by pi CLI' });
      opts.onUiEvent?.({ type: 'session.ended', reason: piUi.stopReason });
      onEvent?.({ type: 'done' });
      return { text: textChunks.join('\n').trim(), toolCalls, tokensUsed, sessionId };
    })();

    const session: AgentSession = {
      result,
      sendMessage,
      end,
      interrupt,
      hardStop,
      setModel,
      pid: child.pid,
      get open() {
        return open;
      },
    };
    this.lastSession = session;
    return session;
  }
}

export interface PiCaps {
  /** pi accepts `--session-id <id>` (create-or-open an exact id); older pi rejects it as an unknown option. */
  sessionIdFlag: boolean;
}

/**
 * Newer pi: `--session-id` both creates and reopens an exact id, so it also covers a resume whose
 * session file was never written (`--session` would say "No session found"). Older pi has no such
 * flag: a fresh run takes no session flag (the id is discovered via get_state) and resume uses `--session`.
 */
export function buildPiArgs(
  spec: AgentRunSpec,
  caps: PiCaps = { sessionIdFlag: true },
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const args = ['--mode', 'rpc'];
  if (spec.sessionId) {
    if (caps.sessionIdFlag) args.push('--session-id', spec.sessionId);
    else if (spec.resume) args.push('--session', spec.sessionId);
  }
  if (spec.systemPrompt) args.push('--append-system-prompt', spec.systemPrompt);
  if (spec.model) args.push('--model', spec.model);
  if (spec.reasoningEffort) args.push('--thinking', spec.reasoningEffort);
  // Fork: pi keeps a project's `.pi/extensions/` out until the project is trusted, and an RPC run
  // has no UI to ask with, so a repo's guards never load (#1789). CEZ_PI_PROJECT_EXTENSIONS passes
  // each top-level guard with `-e` instead, which pi loads in an untrusted project — the run gets
  // the repo's code and trusts nothing of it (no settings, packages, MCP servers, agents).
  if (isTruthy(env.CEZ_PI_PROJECT_EXTENSIONS)) args.push(...projectExtensionArgs(spec.cwd));
  const tools = piTools(spec.allowedTools ?? [], env.CEZ_PI_SANDBOX_BASH === '1' ? undefined : spec.bashAllowlist);
  // Fork: `--tools` is an allowlist that also hides extension tools (e.g. the
  // user's `ask_advisor`); CEZ_PI_EXTRA_TOOLS re-admits named ones. Only applied
  // when an allowlist is already in force, so it never narrows an open run.
  if (tools.length > 0) {
    for (const extra of (env.CEZ_PI_EXTRA_TOOLS ?? '').split(',')) {
      const name = extra.trim();
      if (name && !tools.includes(name)) tools.push(name);
    }
  }
  if (tools.length > 0) args.push('--tools', tools.join(','));
  return args;
}

/** The `-e` list for a repo's own pi extensions: top-level `.ts`/`.js` files of `.pi/extensions/`,
 *  the same entries pi would discover itself, in a stable order. A missing directory adds nothing. */
function projectExtensionArgs(cwd: string): string[] {
  const dir = join(cwd, '.pi', 'extensions');
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && /\.(ts|js)$/.test(entry.name))
    .map((entry) => join(dir, entry.name))
    .sort()
    .flatMap((file) => ['-e', file]);
}

const sessionIdSupport = new Map<string, boolean>();

/** Probes `pi --help` once per binary per process; any doubt assumes the current flag. */
export function piSupportsSessionId(bin: string, env: NodeJS.ProcessEnv): boolean {
  if (process.env.CEZ_DRY_RUN === '1') return true;
  const cached = sessionIdSupport.get(bin);
  if (cached !== undefined) return cached;
  let supported = true;
  try {
    const [file, argv] = spawnableCommand(bin, ['--help'], { env });
    const out = spawnSync(file, argv, { env, encoding: 'utf8', timeout: 5000, input: '', windowsHide: true });
    const text = `${out.stdout ?? ''}${out.stderr ?? ''}`;
    if (out.status === 0 && text.includes('--session')) supported = text.includes('--session-id');
  } catch {
    /* keep the default */
  }
  sessionIdSupport.set(bin, supported);
  return supported;
}

function piTools(tools: string[], bashAllowlist?: string[]): string[] {
  const map: Readonly<Record<string, string>> = {
    Read: 'read',
    Bash: 'bash',
    Edit: 'edit',
    Write: 'write',
    Grep: 'grep',
    Glob: 'find',
  };
  return [
    ...new Set(
      tools
        // Pi can allow/deny the whole bash tool but has no command-prefix
        // equivalent. Fail closed when a workflow requests that narrower mode.
        .filter((tool) => tool !== 'Bash' || !bashAllowlist || bashAllowlist.length === 0)
        .map((tool) => map[tool] ?? tool.toLowerCase()),
    ),
  ];
}

function toPiPrompt(content: ContentBlock[]): {
  message: string;
  images: Array<{ type: 'image'; data: string; mimeType: string }>;
} {
  const text: string[] = [];
  const images: Array<{ type: 'image'; data: string; mimeType: string }> = [];
  for (const block of content) {
    if (block.type === 'text') text.push(block.text);
    else images.push({ type: 'image', data: block.source.data, mimeType: block.source.media_type });
  }
  return { message: text.join('\n'), images };
}

function usageValues(value: unknown): { weighted: number; cost: number | undefined } | undefined {
  if (!isRecord(value)) return undefined;
  const input = number(value.input) ?? 0;
  const output = number(value.output) ?? 0;
  const cacheRead = number(value.cacheRead) ?? 0;
  const cacheWrite = number(value.cacheWrite) ?? 0;
  const cost = isRecord(value.cost) ? number(value.cost.total) : undefined;
  return { weighted: Math.round(input + output + cacheRead * 0.1 + cacheWrite * 1.25), cost };
}

function advisorUsageEvent(entry: unknown): Extract<AgentEvent, { type: 'advisor-usage' }> | undefined {
  if (!isRecord(entry) || entry.type !== 'usage' || entry.kind !== 'advisor' || !isRecord(entry.usage)) return undefined;
  const model = [string(entry.provider), string(entry.model)].filter(Boolean).join('/');
  if (!model) return undefined;
  const usage = entry.usage;
  const usd = isRecord(usage.cost) ? number(usage.cost.total) : undefined;
  return {
    type: 'advisor-usage',
    model,
    inputTokens: (number(usage.input) ?? 0) + (number(usage.cacheRead) ?? 0) + (number(usage.cacheWrite) ?? 0),
    outputTokens: number(usage.output) ?? 0,
    ...(usd !== undefined && usd >= 0 ? { usd } : {}),
  };
}

function emitImages(value: unknown, onEvent?: (event: AgentEvent) => void): void {
  if (!Array.isArray(value)) return;
  for (const part of value) {
    if (isRecord(part) && part.type === 'image') {
      const data = string(part.data);
      const mediaType = string(part.mimeType);
      if (data && mediaType) onEvent?.({ type: 'image', data, mediaType });
    }
  }
}

function contentText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return undefined;
  const text = value
    .map((part) => (isRecord(part) && part.type === 'text' ? string(part.text) : undefined))
    .filter((part): part is string => part !== undefined);
  return text.length > 0 ? text.join('\n') : undefined;
}

function assistantMessageText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return undefined;
  const text = value
    .map((part) => (isRecord(part) && part.type === 'text' ? string(part.text) : undefined))
    .filter((part): part is string => part !== undefined);
  return text.length > 0 ? text.join('') : undefined;
}

/** pi's `data` for a successful `get_state`, when this line is one. */
function piStateAnswer(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value) || value.type !== 'response' || value.command !== 'get_state' || value.success !== true) return undefined;
  return isRecord(value.data) ? value.data : undefined;
}

/**
 * One `get_state` answer through the model gate (#21). `released` says the held first answer is now
 * the truth; `failed` is a switch pi accepted that did not take.
 */
function enforceRequestedModel(
  gate: PiModelGate,
  state: Record<string, unknown>,
  deps: {
    requested: string;
    write: (command: Record<string, unknown>) => boolean;
    onPrompt: () => void;
    onNote: (message: string) => void;
  },
): { released?: boolean; failed?: Error } {
  const reported = reportedPiModel(state);
  if (gate.phase === 'state') {
    if (reported === undefined || piModelsAgree(reported, gate.requested)) {
      gate.phase = 'done';
      if (reported === undefined) deps.onNote(`pi reported no active model — "${deps.requested}" could not be checked`);
      deps.onPrompt();
      return { released: true };
    }
    gate.phase = 'correcting';
    deps.onNote(`pi started on ${formatPiModel(reported)} — switching the session to the requested "${deps.requested}"`);
    deps.write({
      id: MODEL_GATE_SET_MODEL_ID,
      type: 'set_model',
      provider: gate.requested.provider,
      modelId: gate.requested.modelId,
    });
    return {};
  }
  // #21: this answer follows the switch, so it — not the first one — is what the run runs on.
  gate.phase = 'done';
  if (reported !== undefined && piModelsAgree(reported, gate.requested)) {
    deps.onPrompt();
    return { released: true };
  }
  return {
    failed: new Error(
      `pi would not stay on "${deps.requested}"${reported ? ` — it is still on ${formatPiModel(reported)}` : ''}. ` +
      'The run stops rather than carry on another model',
    ),
  };
}

function rpcError(value: Record<string, unknown>): string {
  const error = isRecord(value.error) ? value.error : undefined;
  // pi's RPC failures carry a plain `error` string too (e.g. set_model's "Model not found: …").
  return string(error?.message) ?? string(value.message) ?? string(value.error) ?? `pi RPC command ${string(value.command) ?? 'unknown'} failed`;
}

function waitForExit(child: ChildProcessWithoutNullStreams): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => child.once('close', resolve));
}

function wrapSpawnError(error: NodeJS.ErrnoException, bin: string): Error {
  if (error.code === 'ENOENT') {
    return new Error(`\`${bin}\` not found on PATH — install pi and run \`pi\` once to configure a provider`);
  }
  return error;
}

/** Path to the bundled mock (`scripts/mock-pi-rpc.mjs`), for CEZ_DRY_RUN=1. */
function mockPiPath(): string {
  // Resolved the same way `mockClaudePath` is, rather than through `new URL().pathname`:
  // on Windows that yields a leading-slash `/C:/…` which `spawn` cannot execute.
  const here = dirname(fileURLToPath(import.meta.url));
  // here = <pkg>/dist/core (built) or <pkg>/src/core (tsx dev).
  return resolvePath(here, '..', '..', 'scripts', 'mock-pi-rpc.mjs');
}

function truncate(value: string, max = 200): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
