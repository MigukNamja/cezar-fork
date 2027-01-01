import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import type { AgentEvent, AgentRunResult } from './agent-runner.js';
import { buildChildEnv } from './agent-env.js';
import { detectEnvironment } from './backend-detect.js';
import { createRunner } from './runner-factory.js';
import { buildPiArgs, piSupportsSessionId, PiRunner } from './pi-runner.js';

/**
 * The `pi` runner (#387): a new AgentBackend slotted into the runner seam as
 * ONE class. These lock the three seam-level guarantees the issue asks for —
 * the factory hands back a pi runner, detection degrades gracefully when the
 * pi CLI is absent, and the documented RPC protocol emits the normalized
 * streams every backend shares.
 */

describe('createRunner returns the pi runner', () => {
  it('maps the "pi" id to a PiRunner with backend "pi"', () => {
    const runner = createRunner('pi');
    expect(runner).toBeInstanceOf(PiRunner);
    expect(runner.backend).toBe('pi');
  });
});

describe('backend-detect handles an absent pi CLI', () => {
  const saved = { bin: process.env.CEZ_PI_BIN, dry: process.env.CEZ_DRY_RUN };

  beforeEach(() => {
    delete process.env.CEZ_DRY_RUN; // real probe, not the mock short-circuit
    process.env.CEZ_PI_BIN = join(tmpdir(), 'cez-pi-does-not-exist-xyz');
  });
  afterEach(() => {
    if (saved.bin === undefined) delete process.env.CEZ_PI_BIN;
    else process.env.CEZ_PI_BIN = saved.bin;
    if (saved.dry === undefined) delete process.env.CEZ_DRY_RUN;
    else process.env.CEZ_DRY_RUN = saved.dry;
  });

  it('reports pi as unavailable with a hint, and never rejects (no boot failure)', async () => {
    const checks = await detectEnvironment();
    const pi = checks.find((c) => c.name === 'pi');
    expect(pi).toBeDefined();
    expect(pi!.available).toBe(false);
    expect(pi!.hint).toContain('pi');
    // The probe also runs `--version` on every agent CLI the host really has, which can take
    // longer than the default timeout — and this PR adds omp to that set.
  }, 30_000);
});

describe('a dry-run pi session emits normalized AgentEvents', () => {
  const saved = process.env.CEZ_DRY_RUN;
  let cwd: string;

  beforeEach(() => {
    process.env.CEZ_DRY_RUN = '1'; // swap in the shared mock CLI
    cwd = mkdtempSync(join(tmpdir(), 'cez-pi-run-'));
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CEZ_DRY_RUN;
    else process.env.CEZ_DRY_RUN = saved;
    rmSync(cwd, { recursive: true, force: true });
  });

  it('streams text, a tool call/result and a terminal done over the mock', async () => {
    const runner = new PiRunner();
    expect(runner.backend).toBe('pi');

    const events: AgentEvent[] = [];
    const result = await runner.run(
      { userPrompt: 'investigate the login redirect bug', cwd, timeoutMs: 20_000 },
      (event) => events.push(event),
    );

    const types = events.map((e) => e.type);
    expect(types).toContain('text');
    expect(types).toContain('tool-call');
    expect(types).toContain('tool-result');
    // Every backend's stream is terminated by exactly one `done`.
    expect(types.filter((t) => t === 'done')).toHaveLength(1);
    expect(result.text.length).toBeGreaterThan(0);
  });
});

describe('pi mid-session model switch (#21)', () => {
  const saved = process.env.CEZ_DRY_RUN;
  let cwd: string;

  beforeEach(() => {
    process.env.CEZ_DRY_RUN = '1'; // the shared mock answers `set_model`
    cwd = mkdtempSync(join(tmpdir(), 'cez-pi-set-model-'));
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CEZ_DRY_RUN;
    else process.env.CEZ_DRY_RUN = saved;
    rmSync(cwd, { recursive: true, force: true });
  });

  async function withSession(body: (session: ReturnType<PiRunner['startSession']>) => Promise<void>): Promise<void> {
    const session = new PiRunner().startSession({ userPrompt: 'go', cwd, timeoutMs: 20_000 });
    try {
      await body(session);
    } finally {
      session.interrupt();
      await session.result.catch(() => {});
    }
  }

  it('switches the live session and resolves with the model pi confirmed', async () => {
    await withSession(async (session) => {
      expect(session.setModel).toBeTypeOf('function');
      await expect(session.setModel!('anthropic/claude-sonnet-5-5')).resolves.toEqual({ model: 'anthropic/claude-sonnet-5-5' });
    });
  });

  it('refuses an unconfigured model with pi\'s own error', async () => {
    await withSession(async (session) => {
      const result = await session.setModel!('anthropic/missing-model');
      expect(result).toEqual({ error: expect.stringContaining('Model not found') });
    });
  });

  it('refuses a model without a provider before it reaches pi', async () => {
    await withSession(async (session) => {
      const result = await session.setModel!('sonnet');
      expect(result).toEqual({ error: expect.stringContaining('expected provider/model') });
    });
  });
});

/** The argv tests carry no sessionId, so the session flag never shows; env is the third argument. */
const CAPS = { sessionIdFlag: true };

describe('pi RPC argv', () => {
  it('uses pi RPC mode, exact session selection, provider/model, and pi tool names', () => {
    expect(
      buildPiArgs({
        cwd: '/repo',
        userPrompt: 'task',
        sessionId: 'session-1',
        resume: true,
        model: 'openai/gpt-5.1',
        systemPrompt: 'Keep changes focused.',
        allowedTools: ['Read', 'Bash', 'Edit', 'Write', 'Grep', 'Glob'],
      }),
    ).toEqual([
      '--mode',
      'rpc',
      '--session-id',
      'session-1',
      '--append-system-prompt',
      'Keep changes focused.',
      '--model',
      'openai/gpt-5.1',
      '--tools',
      'read,bash,edit,write,grep,find',
    ]);
  });

  it('creates a new exact session id instead of invoking the interactive resume picker', () => {
    expect(buildPiArgs({ cwd: '/repo', userPrompt: 'task', sessionId: 'session-1' })).toEqual([
      '--mode',
      'rpc',
      '--session-id',
      'session-1',
    ]);
  });

  it('old pi (no --session-id): fresh run passes no session flag, resume uses --session', () => {
    const old = { sessionIdFlag: false };
    expect(buildPiArgs({ cwd: '/repo', userPrompt: 'task', sessionId: 's1' }, old)).toEqual(['--mode', 'rpc']);
    expect(buildPiArgs({ cwd: '/repo', userPrompt: 'task', sessionId: 's1', resume: true }, old)).toEqual([
      '--mode',
      'rpc',
      '--session',
      's1',
    ]);
  });

  it('detects --session-id support from `--help`, cached per binary, defaulting to supported', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-help-'));
    const mk = (name: string, help: string): string => {
      const f = join(dir, name);
      writeFileSync(f, `#!/bin/sh\necho '${help}'\n`, { mode: 0o755 });
      return f;
    };
    const dry = process.env.CEZ_DRY_RUN;
    delete process.env.CEZ_DRY_RUN;
    try {
      expect(piSupportsSessionId(mk('old', '--session <path|id>  Use specific session'), process.env)).toBe(false);
      expect(piSupportsSessionId(mk('new', '--session-id <id>  x\n--session <id>'), process.env)).toBe(true);
      expect(piSupportsSessionId(join(dir, 'missing'), process.env)).toBe(true);
    } finally {
      if (dry !== undefined) process.env.CEZ_DRY_RUN = dry;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed by disabling bash when a command-prefix allowlist cannot be represented', () => {
    expect(
      buildPiArgs({
        cwd: '/repo',
        userPrompt: 'task',
        allowedTools: ['Read', 'Bash'],
        bashAllowlist: ['npm test'],
      }),
    ).toEqual(['--mode', 'rpc', '--tools', 'read']);
  });

  it('re-admits extension tools named in CEZ_PI_EXTRA_TOOLS, only under an allowlist', () => {
    const spec = { cwd: '/repo', userPrompt: 'task', allowedTools: ['Read'] };
    const env = { CEZ_PI_EXTRA_TOOLS: 'ask_advisor, record_advisor_outcome,read' };
    expect(buildPiArgs(spec, CAPS, env)).toEqual(['--mode', 'rpc', '--tools', 'read,ask_advisor,record_advisor_outcome']);
    expect(buildPiArgs({ cwd: '/repo', userPrompt: 'task' }, CAPS, env)).toEqual(['--mode', 'rpc']);
  });

  it('keeps bash under an allowlist only when CEZ_PI_SANDBOX_BASH is 1', () => {
    const spec = { cwd: '/repo', userPrompt: 'task', allowedTools: ['Read', 'Bash'], bashAllowlist: ['npm test'] };
    expect(buildPiArgs(spec, CAPS, { CEZ_PI_SANDBOX_BASH: '1' })).toEqual(['--mode', 'rpc', '--tools', 'read,bash']);
    expect(buildPiArgs(spec, CAPS, { CEZ_PI_SANDBOX_BASH: '0' })).toEqual(['--mode', 'rpc', '--tools', 'read']);
    expect(buildPiArgs(spec, CAPS, {})).toEqual(['--mode', 'rpc', '--tools', 'read']);
  });

  it('passes a repo\u2019s own pi extensions with -e only when CEZ_PI_PROJECT_EXTENSIONS is on', () => {
    const repo = mkdtempSync(join(tmpdir(), 'cez-pi-ext-'));
    try {
      const dir = join(repo, '.pi', 'extensions');
      mkdirSync(join(dir, 'gitleaks-gate'), { recursive: true });
      for (const name of ['tail-floor.ts', 'ghhost-guard.ts', 'notes.md', '.hidden.ts']) writeFileSync(join(dir, name), '');
      writeFileSync(join(dir, 'gitleaks-gate', 'classify.ts'), '');
      const spec = { cwd: repo, userPrompt: 'task' };
      expect(buildPiArgs(spec, CAPS, { CEZ_PI_PROJECT_EXTENSIONS: '1' })).toEqual([
        '--mode', 'rpc',
        '-e', join(dir, 'ghhost-guard.ts'),
        '-e', join(dir, 'tail-floor.ts'),
      ]);
      expect(buildPiArgs(spec, CAPS, {})).toEqual(['--mode', 'rpc']);
      expect(buildPiArgs(spec, CAPS, { CEZ_PI_PROJECT_EXTENSIONS: '0' })).toEqual(['--mode', 'rpc']);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('adds nothing when the repo has no extensions directory', () => {
    const repo = mkdtempSync(join(tmpdir(), 'cez-pi-ext-'));
    try {
      expect(buildPiArgs({ cwd: repo, userPrompt: 'task' }, CAPS, { CEZ_PI_PROJECT_EXTENSIONS: '1' })).toEqual(['--mode', 'rpc']);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('pi spawns under pi credentials, not another runner', () => {
  const source: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    ANTHROPIC_API_KEY: 'ant',
    OPENAI_API_KEY: 'oai',
    OPENROUTER_API_KEY: 'orr',
    SOME_UNRELATED_SECRET: 'nope',
  };

  it('gives pi the multi-provider set a provider/model id can name', () => {
    const env = buildChildEnv({ backend: 'pi', source });
    expect(env.ANTHROPIC_API_KEY).toBe('ant');
    expect(env.OPENAI_API_KEY).toBe('oai');
    expect(env.OPENROUTER_API_KEY).toBe('orr');
  });

  it('still withholds everything outside the allowlist — pi is not a full-env escape hatch', () => {
    expect(buildChildEnv({ backend: 'pi', source }).SOME_UNRELATED_SECRET).toBeUndefined();
  });

  it('leaves claude Anthropic-only — widening pi must not widen claude', () => {
    const env = buildChildEnv({ backend: 'claude', source });
    expect(env.ANTHROPIC_API_KEY).toBe('ant');
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
  });

  it('never inherits Claude Code’s cloud credentials — pi does not read its toggles', () => {
    // `CLAUDE_CODE_USE_BEDROCK` / `_USE_VERTEX` unlock the AWS/GCP credential families for the
    // backend that is given the `CLAUDE_` prefix to read them. pi is not Claude Code and reads
    // neither toggle, so a host that configured Claude Code for Bedrock must not thereby hand a
    // pi process its cloud keys. OpenCode — the same `provider/model` shape — is the control.
    const cloudSource: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_USE_VERTEX: '1',
      CLAUDE_CONFIG_DIR: '/home/u/.claude',
      AWS_ACCESS_KEY_ID: 'akid',
      AWS_SECRET_ACCESS_KEY: 'asak',
      GOOGLE_APPLICATION_CREDENTIALS: '/home/u/gcp.json',
      GOOGLE_CLOUD_PROJECT: 'proj',
    };
    for (const backend of ['pi', 'opencode'] as const) {
      const env = buildChildEnv({ backend, source: cloudSource });
      expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
      expect(env.GOOGLE_CLOUD_PROJECT).toBeUndefined();
      expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    }
    // …and claude still gets exactly what the toggles exist to deliver.
    expect(buildChildEnv({ backend: 'claude', source: cloudSource }).AWS_ACCESS_KEY_ID).toBe('akid');
  });

  it('keeps the seam identity pi-specific', () => {
    expect(new PiRunner().backend).toBe('pi');
  });
});

const spawnHook = vi.hoisted(() => ({ override: null as null | (() => unknown) }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) =>
      spawnHook.override ? spawnHook.override() : actual.spawn(...args),
  };
});

// The fake-pi helpers below install a spawn override, and not every one of them clears it; without
// this a later test that spawns a real binary is handed the previous test's fake child.
afterEach(() => { spawnHook.override = null; });

describe('pi session input after child exit', () => {
  it.each([false, true])(
    'stops accepting messages after spontaneous child exit (stdout held open: %s)',
    async (holdStdoutOpen) => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null as number | null, signalCode: null, pid: 4244,
        kill: vi.fn(() => true),
      }) as unknown as ChildProcessWithoutNullStreams;
      const stdout = child.stdout as PassThrough;
      spawnHook.override = () => child;
      const session = new PiRunner({ bin: 'pi', timeoutMs: 0 }).startSession({
        userPrompt: 'do it', cwd: process.cwd(),
      });
      let resultSettled = false;
      void session.result.then(() => { resultSettled = true; }, () => { resultSettled = true; });
      try {
        expect(session.open).toBe(true);
        expect(child.stdin.writable).toBe(true);
        Object.assign(child, { exitCode: 0 });
        child.emit('exit', 0, null);
        if (!holdStdoutOpen) stdout.end();

        expect(session.open).toBe(false);
        expect(session.sendMessage([{ type: 'text', text: 'x' }])).toBe(false);
        if (holdStdoutOpen) {
          // A grandchild can inherit stdout and keep the result loop waiting after exit.
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(stdout.readableEnded).toBe(false);
          expect(resultSettled).toBe(false);
          expect(session.open).toBe(false);
          expect(session.sendMessage([{ type: 'text', text: 'x' }])).toBe(false);
        }
      } finally {
        stdout.end();
        await session.result;
        child.stdin.destroy();
        child.stderr.destroy();
        spawnHook.override = null;
      }
    },
  );
});

/**
 * The model gate (#21). A run recorded `anthropic/claude-sonnet-5-5` and ran every step as
 * `splash/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M`, because pi applied `--model` and a pi extension
 * then moved the session on `session_start` — silently, and before a single token was spent. These
 * drive a fake pi through that exchange: the runner must not hand it a prompt until it names the
 * model cezar asked for, and what the record learns must be the model that ended up running.
 */
const QWEN = { provider: 'splash', id: 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M' };
const ANTHROPIC = { provider: 'anthropic', id: 'claude-sonnet-5-5' };
const OPUS = { provider: 'anthropic', id: 'claude-opus-5-5' };
const REQUESTED = 'anthropic/claude-sonnet-5-5';

const stateAnswer = (id: unknown, model?: { provider: string; id: string }): Record<string, unknown> => ({
  id,
  type: 'response',
  command: 'get_state',
  success: true,
  data: { sessionId: 'sess-1', ...(model ? { model } : {}), thinkingLevel: 'medium' },
});
const switchedTo = (id: unknown): Record<string, unknown> => ({
  id, type: 'response', command: 'set_model', success: true, data: ANTHROPIC,
});

/** A pi that speaks enough RPC for one exchange, and records every command the runner wrote. */
function fakePi(
  reply: (command: Record<string, unknown>, send: (value: unknown) => void) => void,
): {
  commands: Array<Record<string, unknown>>;
  events: AgentEvent[];
  ui: Array<Record<string, unknown>>;
  finish: () => Promise<AgentRunResult>;
  expectFailure: (pattern: RegExp) => Promise<void>;
} {
  const commands: Array<Record<string, unknown>> = [];
  const events: AgentEvent[] = [];
  const ui: Array<Record<string, unknown>> = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: 0 as number | null, signalCode: null, pid: 4245,
    kill: vi.fn(() => true),
  }) as unknown as ChildProcessWithoutNullStreams;
  const stdout = child.stdout as PassThrough;
  let buffer = '';
  (child.stdin as PassThrough).on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const command = JSON.parse(buffer.slice(0, index)) as Record<string, unknown>;
      buffer = buffer.slice(index + 1);
      commands.push(command);
      reply(command, (value) => { if (!stdout.writableEnded) stdout.write(`${JSON.stringify(value)}\n`); });
      index = buffer.indexOf('\n');
    }
  });
  // Before the spawn: the runner spawns synchronously inside startSession.
  spawnHook.override = () => child;
  const session = new PiRunner({ bin: 'pi', timeoutMs: 0 }).startSession(
    { userPrompt: 'go', cwd: process.cwd(), model: REQUESTED },
    (event) => events.push(event),
    { onUiEvent: (event) => ui.push(event as unknown as Record<string, unknown>) },
  );
  const drain = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
  return {
    commands,
    events,
    ui,
    finish: async () => {
      await drain();
      session.end();
      stdout.end();
      return session.result;
    },
    expectFailure: async (pattern) => {
      await drain();
      stdout.end();
      await expect(session.result).rejects.toThrow(pattern);
    },
  };
}

describe('pi advisor usage entries', () => {
  const usageEntry = (kind: string): Record<string, unknown> => ({
    type: 'entry_appended',
    entry: {
      type: 'usage', kind, provider: 'anthropic', model: 'claude-opus-5-5',
      usage: { input: 900, output: 200, cacheRead: 100, cacheWrite: 0, totalTokens: 1200, cost: { total: 0.42 } },
    },
  });

  it('surfaces an advisor entry as advisor-usage, and ignores other usage kinds', async () => {
    const pi = fakePi((command, send) => {
      if (command.type === 'get_state') send(stateAnswer(command.id, ANTHROPIC));
      if (command.type === 'prompt') {
        send(usageEntry('advisor'));
        send(usageEntry('cache_warm'));
        send({ type: 'agent_settled' });
      }
    });
    await pi.finish();
    expect(pi.events.filter((e) => e.type === 'advisor-usage')).toEqual([
      { type: 'advisor-usage', model: 'anthropic/claude-opus-5-5', inputTokens: 1000, outputTokens: 200, usd: 0.42 },
    ]);
    expect(pi.events.some((e) => e.type === 'cost')).toBe(false);
  });
});

/**
 * The stalled-stream hold (#2313). A provider stall pi itself retries must not fail the step:
 * the failed model call is held until pi's own retry resolves, and only an unresolved hold at
 * session end is reported — the old path emitted on the first error, and the caller's interrupt
 * aborted pi's backoff sleep ("Retry cancelled").
 */
const stalledStream = 'terminated: Body Timeout Error (UND_ERR_BODY_TIMEOUT)';
const failedModelCall = (errorMessage: string): Record<string, unknown> => ({
  type: 'message_end',
  message: { role: 'assistant', stopReason: 'error', errorMessage, content: [] },
});
const answeredModelCall = (text: string): Record<string, unknown> => ({
  type: 'message_end',
  message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] },
});
const retryStarted = { type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: stalledStream };

describe('a stalled stream pi retries does not fail the step (#2313)', () => {
  it('holds the failed call while pi retries, and a successful retry carries the turn on', async () => {
    const pi = fakePi((command, send) => {
      if (command.type === 'get_state') send(stateAnswer(command.id, ANTHROPIC));
      if (command.type === 'prompt') {
        send(failedModelCall(stalledStream));
        send(retryStarted);
        send(answeredModelCall('the reply that finally arrived'));
        send({ type: 'auto_retry_end', success: true, attempt: 1 });
        send({ type: 'agent_settled' });
      }
    });
    const result = await pi.finish();
    expect(pi.events.some((e) => e.type === 'error')).toBe(false);
    expect(pi.events.some((e) => e.type === 'turn-end')).toBe(true);
    expect(result.text).toContain('the reply that finally arrived');
  });

  it('fails the step with pi\u2019s final error when the retry budget runs out at agent_settled', async () => {
    const pi = fakePi((command, send) => {
      if (command.type === 'get_state') send(stateAnswer(command.id, ANTHROPIC));
      if (command.type === 'prompt') {
        send(failedModelCall(stalledStream));
        send(retryStarted);
        send(failedModelCall(`${stalledStream} (attempt 2)`));
        send({ type: 'agent_settled' });
      }
    });
    await pi.finish();
    const errors = pi.events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ type: 'error', message: `${stalledStream} (attempt 2)` });
  });

  it('reports the held failure when the session ends before the retry resolves', async () => {
    const pi = fakePi((command, send) => {
      if (command.type === 'get_state') send(stateAnswer(command.id, ANTHROPIC));
      if (command.type === 'prompt') {
        send(failedModelCall(stalledStream));
        send(retryStarted);
      }
    });
    await pi.finish();
    const errors = pi.events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ type: 'error', message: stalledStream });
  });

  it('reports pi\u2019s cancellation when a retry is aborted, and not the held failure twice', async () => {
    const pi = fakePi((command, send) => {
      if (command.type === 'get_state') send(stateAnswer(command.id, ANTHROPIC));
      if (command.type === 'prompt') {
        send(failedModelCall(stalledStream));
        send(retryStarted);
        send({ type: 'auto_retry_end', success: false, attempt: 1, finalError: 'Retry cancelled' });
        send({ type: 'agent_settled' });
      }
    });
    await pi.finish();
    const errors = pi.events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ type: 'error', message: 'Retry cancelled' });
  });
});

describe('pi is not given a prompt until it runs the model asked for', () => {
  it('lets the prompt through when pi already named the requested model', async () => {
    const pi = fakePi((command, send) => {
      if (command.type === 'get_state') send(stateAnswer(command.id, ANTHROPIC));
      if (command.type === 'prompt') send({ type: 'agent_settled' });
    });
    const result = await pi.finish();
    expect(pi.commands.map((c) => c.type)).toEqual(['get_state', 'prompt']);
    expect(result.sessionId).toBe('sess-1');
  });

  it('switches a session an extension moved back to the requested model, and says so', async () => {
    const pi = fakePi((command, send) => {
      if (command.type === 'get_state') send(stateAnswer(command.id, command.id === 'cezar-state' ? QWEN : ANTHROPIC));
      if (command.type === 'set_model') send(switchedTo(command.id));
      if (command.type === 'prompt') send({ type: 'agent_settled' });
    });
    await pi.finish();

    expect(pi.commands.map((c) => c.type)).toEqual(['get_state', 'set_model', 'get_state', 'prompt']);
    expect(pi.commands[1]).toMatchObject({ provider: 'anthropic', modelId: 'claude-sonnet-5-5' });
    expect(pi.events.some((e) => e.type === 'note' && /pi started on splash\/unsloth/.test(String(e.message)))).toBe(true);
  });

  it('applies the spawn\'s thinking level to the session it switched', async () => {
    const commands: Array<Record<string, unknown>> = [];
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: 0 as number | null, signalCode: null, pid: 4246, kill: vi.fn(() => true),
    }) as unknown as ChildProcessWithoutNullStreams;
    let buffer = '';
    (child.stdin as PassThrough).on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const command = JSON.parse(buffer.slice(0, index)) as Record<string, unknown>;
        buffer = buffer.slice(index + 1);
        commands.push(command);
        const send = (value: unknown): void => {
          if (!(child.stdout as PassThrough).writableEnded) (child.stdout as PassThrough).write(`${JSON.stringify(value)}\n`);
        };
        if (command.type === 'get_state') send(stateAnswer(command.id, command.id === 'cezar-state' ? QWEN : OPUS));
        if (command.type === 'set_model') send({ id: command.id, type: 'response', command: 'set_model', success: true, data: OPUS });
        if (command.type === 'prompt') send({ type: 'agent_settled' });
        index = buffer.indexOf('\n');
      }
    });
    spawnHook.override = () => child;
    const session = new PiRunner({ bin: 'pi', timeoutMs: 0 }).startSession({
      userPrompt: 'go', cwd: process.cwd(), model: 'anthropic/claude-opus-5-5', reasoningEffort: 'xhigh',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    session.end();
    (child.stdout as PassThrough).end();
    await session.result;

    const level = commands.find((c) => c.type === 'set_thinking_level');
    expect(level).toMatchObject({ level: 'xhigh' });
    expect(commands.map((c) => c.type)).toEqual(['get_state', 'set_model', 'set_thinking_level', 'get_state', 'prompt']);
  });

  it('records the model that ended up running, never the one pi started on', async () => {
    const pi = fakePi((command, send) => {
      if (command.type === 'get_state') send(stateAnswer(command.id, command.id === 'cezar-state' ? QWEN : ANTHROPIC));
      if (command.type === 'set_model') send(switchedTo(command.id));
      if (command.type === 'prompt') send({ type: 'agent_settled' });
    });
    await pi.finish();
    const started = pi.ui.filter((e) => e.type === 'session.started');
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ sessionId: 'sess-1', model: 'claude-sonnet-5-5' });
  });

  it('carries on when pi names no model at all, and says the check found nothing', async () => {
    const pi = fakePi((command, send) => {
      if (command.type === 'get_state') send(stateAnswer(command.id));
      if (command.type === 'prompt') send({ type: 'agent_settled' });
    });
    await pi.finish();
    expect(pi.commands.map((c) => c.type)).toEqual(['get_state', 'prompt']);
    expect(pi.events.some((e) => e.type === 'note' && /could not be checked/.test(String(e.message)))).toBe(true);
  });

  it('stops the run when pi refuses the switch, rather than carrying on another model', async () => {
    const pi = fakePi((command, send) => {
      if (command.type === 'get_state') send(stateAnswer(command.id, QWEN));
      if (command.type === 'set_model') {
        send({
          id: command.id, type: 'response', command: 'set_model', success: false,
          error: 'Model not found: anthropic/claude-sonnet-5-5',
        });
      }
    });
    // The kill the gate raises leaves pi on a signal exit; the model is the reason the run stopped.
    await pi.expectFailure(/pi refused "anthropic\/claude-sonnet-5-5"/);
    expect(pi.commands.some((c) => c.type === 'prompt')).toBe(false);
    expect(pi.events.find((e) => e.type === 'error')?.message).toMatch(/pi refused/);
  });

  it('stops the run when a switch pi accepted did not take', async () => {
    const pi = fakePi((command, send) => {
      if (command.type === 'get_state') send(stateAnswer(command.id, command.id === 'cezar-state' ? QWEN : QWEN));
      if (command.type === 'set_model') send(switchedTo(command.id));
    });
    await pi.expectFailure(/pi would not stay on "anthropic\/claude-sonnet-5-5"/);
    expect(pi.commands.some((c) => c.type === 'prompt')).toBe(false);
  });
});

describe('a stop cezar sent is not a pi failure', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it('settles an interrupt that comes back as exit 143 without an error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-pi-term-'));
    dirs.push(dir);
    const bin = join(dir, 'pi.mjs');
    writeFileSync(
      bin,
      `#!/usr/bin/env node\nif (process.argv.includes('--help')) { console.log('--session-id'); process.exit(0); }\nprocess.on('SIGTERM', () => process.exit(143));\nconsole.log(JSON.stringify({type:'response',command:'get_state',success:true,data:{sessionId:'s1'}}));\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o755 },
    );
    const events: AgentEvent[] = [];
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    const session = new PiRunner({ bin, timeoutMs: 0 }).startSession({ cwd: dir, userPrompt: 'hi' }, (e) => {
      events.push(e);
      if (e.type === 'session') ready();
    });
    await started;
    session.interrupt();
    await expect(session.result).resolves.toMatchObject({ sessionId: 's1' });
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.at(-1)).toEqual({ type: 'done' });
  });

  it('still reports a real exit 143 nobody asked for', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-pi-term-'));
    dirs.push(dir);
    const bin = join(dir, 'pi.mjs');
    writeFileSync(bin, `#!/usr/bin/env node\nif (process.argv.includes('--help')) { console.log('--session-id'); process.exit(0); }\nprocess.exit(143);\n`, { mode: 0o755 });
    await expect(new PiRunner({ bin, timeoutMs: 0 }).run({ cwd: dir, userPrompt: 'hi' })).rejects.toThrow('exited with code 143');
  });
});
