import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withDirectoryLock } from './directory-lock.ts';
import { ownLeaseIdentitySync, processStartSync } from './process-identity.ts';

const own = ownLeaseIdentitySync();
const linuxOnly = own && process.platform === 'linux';
const FOREIGN_NAMESPACE = 'pid:[12345]';
const dirs: string[] = [];

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cezar-directory-lock-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A lock directory left by another server: its name is the pid, its contents the identity. */
function stageLock(dir: string, pid: number, identity: Record<string, unknown> | null, quietMs = 0): string {
  const lock = join(dir, 'connections.lock');
  mkdirSync(lock);
  const owner = join(lock, String(pid));
  if (identity !== null) writeFileSync(owner, JSON.stringify(identity));
  else writeFileSync(owner, '');
  if (quietMs) {
    const when = new Date(Date.now() - quietMs);
    utimesSync(owner, when, when);
    utimesSync(lock, when, when);
  }
  return lock;
}

function previousIncarnation(): Record<string, unknown> {
  return { pid: process.pid, start: 'not-when-this-process-started', boot: own!.boot, host: own!.host, pidNamespace: own!.pidNamespace };
}

function identity(): Record<string, unknown> {
  return { pid: process.pid, start: own!.start, boot: own!.boot, host: own!.host, pidNamespace: own!.pidNamespace };
}

describe('directory lease identity (#28)', () => {
  it('reclaims a lease whose pid the container reused', async () => {
    const lock = stageLock(directory(), process.pid, previousIncarnation(), 120_000);
    await expect(withDirectoryLock(lock, async () => {
      expect(readFileSync(join(lock, String(process.pid)), 'utf8')).toContain('"start"');
      return 'taken';
    })).resolves.toBe('taken');
  });

  it('reclaims a lease whose pid is a live but different process', async () => {
    const lock = stageLock(directory(), process.ppid, previousIncarnation(), 120_000);
    await expect(withDirectoryLock(lock, async () => 'taken')).resolves.toBe('taken');
  });

  it('reclaims a lease left by an earlier boot', async () => {
    const lock = stageLock(directory(), process.ppid, { ...identity(), boot: '00000000-0000-0000-0000-000000000000' }, 120_000);
    await expect(withDirectoryLock(lock, async () => 'taken')).resolves.toBe('taken');
  });

  it('waits for the holder of a lease it can verify, and never takes it over silently', async () => {
    const dir = directory();
    const holder = processStartSync(process.ppid);
    const lock = stageLock(dir, process.ppid, {
      pid: process.ppid, start: holder.start, boot: own!.boot, host: own!.host, pidNamespace: own!.pidNamespace,
    }, 0);
    const reclaims: string[] = [];
    // Two seconds of waiting, then a real failure: never a silent takeover of a live holder.
    await expect(withDirectoryLock(lock, async () => 'stolen', { onReclaim: (message) => reclaims.push(message) }))
      .rejects.toThrow();
    expect(reclaims).toEqual([]);
    expect(readFileSync(join(lock, String(process.ppid)), 'utf8')).toContain(process.ppid.toString());
  });

  it('waits for a holder it cannot verify while its heartbeat beats', async () => {
    const lock = stageLock(directory(), process.pid, { pid: process.pid, host: own!.host, pidNamespace: FOREIGN_NAMESPACE }, 0);
    await expect(withDirectoryLock(lock, async () => 'stolen', { staleMs: 60_000 })).rejects.toThrow();
  });

  it('reclaims a holder it cannot verify once its heartbeat has stopped', async () => {
    const lock = stageLock(directory(), process.pid, { pid: process.pid, host: own!.host, pidNamespace: FOREIGN_NAMESPACE }, 120_000);
    await expect(withDirectoryLock(lock, async () => 'taken', { staleMs: 60_000 })).resolves.toBe('taken');
  });

  it('waits for a claim in progress, and reclaims a directory that died before it named itself', async () => {
    const fresh = stageLock(directory(), process.pid, null, 0);
    await expect(withDirectoryLock(fresh, async () => 'stolen')).rejects.toThrow();
    const quiet = stageLock(directory(), process.pid, null, 120_000);
    await expect(withDirectoryLock(quiet, async () => 'taken')).resolves.toBe('taken');
  });

  it('does not run a second holder while the first is still inside the lease', async () => {
    const lock = join(directory(), 'connections.lock');
    const order: string[] = [];
    let resume!: () => void;
    const first = withDirectoryLock(lock, async () => {
      order.push('first-in');
      await new Promise<void>((resolve) => { resume = resolve; });
      order.push('first-out');
    });
    await vi.waitFor(() => expect(order).toEqual(['first-in']));
    const second = withDirectoryLock(lock, async () => { order.push('second-in'); order.push('second-out'); });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(order).toEqual(['first-in']);
    resume();
    await Promise.all([first, second]);
    expect(order).toEqual(['first-in', 'first-out', 'second-in', 'second-out']);
  });

  it('reports a lease it took over, with the lock and the reason', async () => {
    const lock = stageLock(directory(), process.ppid, previousIncarnation(), 120_000);
    const reclaims: string[] = [];
    await withDirectoryLock(lock, async () => 'taken', { onReclaim: (message) => reclaims.push(message) });
    expect(reclaims.join(' ')).toContain('connections.lock');
    expect(reclaims.join(' ')).toMatch(/different process|earlier boot|gone/);
  });

  linuxOnly
    ? it('compares the recorded start time against the pid it finds', async () => {
      const recycled = stageLock(directory(), process.ppid, previousIncarnation(), 120_000);
      await expect(withDirectoryLock(recycled, async () => 'taken')).resolves.toBe('taken');
    })
    : it.skip('compares the recorded start time against the pid it finds', async () => {});
});