import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AutomationStore } from './store.ts';
import { ownLeaseIdentitySync } from '../runtime/process-identity.ts';

const own = ownLeaseIdentitySync()!;
const POLL_LOCK = 'automation-poll.lock';
const FOREIGN_NAMESPACE = 'pid:[12345]';
const dirs: string[] = [];

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cezar-lease-identity-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A lock a previous server wrote: a pid, and the identity that pid had when it wrote. */
function writeLock(dir: string, owner: Record<string, unknown>): string {
  const path = join(dir, POLL_LOCK);
  writeFileSync(path, JSON.stringify({ pid: owner.pid, token: 'previous', startedAt: '2026-12-08T00:00:00.000Z', owner }));
  return path;
}

function backdate(path: string, ms: number): void {
  const when = new Date(Date.now() - ms);
  utimesSync(path, when, when);
}

/**
 * Drop the lock primitive's own guard file. It recovers by itself in fifteen seconds; a test that
 * wants the second contender to reach the identity check has to get past it first.
 */
function forgetGuard(dir: string): void {
  rmSync(join(dir, `${POLL_LOCK}.guard`), { recursive: true, force: true });
}

/**
 * Rewrite the lock this process just wrote so its identity can no longer be verified against its
 * pid — another namespace, no start token — with the token itself intact so the holder keeps it.
 */
function makeUnverifiable(dir: string): string {
  const path = join(dir, POLL_LOCK);
  const record = JSON.parse(readFileSync(path, 'utf8')) as { owner: Record<string, unknown> };
  record.owner = { pid: record.owner.pid, host: record.owner.host, pidNamespace: FOREIGN_NAMESPACE };
  writeFileSync(path, JSON.stringify(record));
  return path;
}

function identityOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { pid: process.pid, start: own.start, boot: own.boot, host: own.host, pidNamespace: own.pidNamespace, ...overrides };
}

describe('automation lease identity (#28)', () => {
  it('records the identity of the holder it leaves behind', () => {
    const dir = directory();
    const lease = AutomationStore.open(dir).acquireLease();
    expect(lease).toBeDefined();
    const written = JSON.parse(readFileSync(join(dir, POLL_LOCK), 'utf8'));
    expect(written.owner).toMatchObject({ pid: process.pid, start: own.start, boot: own.boot, host: own.host, pidNamespace: own.pidNamespace });
    lease!.release();
  });

  it('reclaims the lock of our own pid after the container reused it (#28)', () => {
    const dir = directory();
    // The pid the ticket recorded: our own, held by an earlier incarnation of this server.
    const path = writeLock(dir, identityOf({ start: '12345.6789' }));
    expect(AutomationStore.open(dir).acquireLease()).toBeDefined();
    expect(JSON.parse(readFileSync(path, 'utf8')).owner.start).toBe(own.start);
  });

  it('reclaims a lock whose pid is a live but different process', () => {
    const dir = directory();
    const reclaimed = writeLock(dir, identityOf({ pid: process.ppid, start: 'not-this-processs-start' }));
    expect(AutomationStore.open(dir).acquireLease()).toBeDefined();
    expect(JSON.parse(readFileSync(reclaimed, 'utf8')).pid).toBe(process.pid);
  });

  it('reclaims a lock left by an earlier boot', () => {
    const dir = directory();
    writeLock(dir, identityOf({ boot: '00000000-0000-0000-0000-000000000000' }));
    expect(AutomationStore.open(dir).acquireLease()).toBeDefined();
  });

  it('honours the lock of a live owner whose identity matches, however old the lock is', () => {
    const dir = directory();
    const path = writeLock(dir, identityOf());
    backdate(path, 10 * 60_000 + 60_000);
    expect(AutomationStore.open(dir).acquireLease(10_000)).toBeUndefined();
  });

  it('waits on an owner it cannot verify while its heartbeat is beating', async () => {
    const dir = directory();
    AutomationStore.open(dir, { leaseHeartbeatMs: 20 }).acquireLease(400);
    const path = makeUnverifiable(dir);
    expect(readFileSync(path, 'utf8')).not.toContain('"start"');
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(AutomationStore.open(dir).acquireLease(400)).toBeUndefined();
  });

  it('reclaims an owner it cannot verify once its heartbeat has stopped', () => {
    const dir = directory();
    const quiet = AutomationStore.open(dir, { leaseHeartbeatMs: 10_000 }).acquireLease(10 * 60_000)!;
    const path = makeUnverifiable(dir);
    backdate(path, 10 * 60_000);
    forgetGuard(dir);
    expect(AutomationStore.open(dir).acquireLease(10 * 60_000)).toBeDefined();
    quiet.release();
  });

  it('names the lock and the reason when it takes one over', () => {
    const dir = directory();
    writeLock(dir, identityOf({ start: 'not-our-start' }));
    const reclaims: string[] = [];
    expect(AutomationStore.open(dir, { onLeaseReclaim: (message) => reclaims.push(message) }).acquireLease()).toBeDefined();
    expect(reclaims.join(' ')).toContain(POLL_LOCK);
    expect(reclaims.join(' ')).toMatch(/different process|earlier boot|gone/);
  });

  it('falls back to the age rule for a lock with no usable pid, however it got that way', () => {
    for (const contents of ['', '{"pid":', 'null', '{"token":"x"}']) {
      const dir = directory();
      const path = join(dir, POLL_LOCK);
      writeFileSync(path, contents);
      const store = AutomationStore.open(dir);
      expect(store.acquireLease(10 * 60_000), contents).toBeUndefined();
      backdate(path, 10 * 60_000 + 60_000);
      const taken = store.acquireLease(10 * 60_000);
      expect(taken, contents).toBeDefined();
      expect(statSync(path).size, contents).toBeGreaterThan(0);
      taken!.release();
    }
  });

  it('honours a lock an older version wrote while it is fresh, and takes it over once it is stale', () => {
    const dir = directory();
    const path = join(dir, POLL_LOCK);
    writeFileSync(path, JSON.stringify({ pid: process.ppid, token: 'previous', startedAt: '2026-12-08T00:00:00.000Z' }));
    const store = AutomationStore.open(dir);
    expect(store.acquireLease(10 * 60_000)).toBeUndefined();
    backdate(path, 10 * 60_000 + 60_000);
    expect(store.acquireLease(10 * 60_000)).toBeDefined();
  });

  it('refreshes the lock of a live owner so a slow poller is not taken over', async () => {
    const dir = directory();
    const store = AutomationStore.open(dir, { leaseHeartbeatMs: 20 });
    const lease = store.acquireLease(10 * 60_000)!;
    backdate(join(dir, POLL_LOCK), 10 * 60_000);
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(statSync(join(dir, POLL_LOCK)).mtimeMs).toBeGreaterThan(Date.now() - 5_000);
    expect(lease.isValid()).toBe(true);
    lease.release();
  });

  it('stops calling its lease valid once the lock names somebody else', () => {
    const dir = directory();
    const lease = AutomationStore.open(dir).acquireLease(10 * 60_000)!;
    expect(lease.isValid()).toBe(true);
    writeLock(dir, identityOf({ pid: process.ppid }));
    expect(lease.isValid()).toBe(false);
    lease.release();
  });
});