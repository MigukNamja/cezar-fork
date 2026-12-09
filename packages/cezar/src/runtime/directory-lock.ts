/**
 * One cross-process directory lease, shared by the tracker connection store and the tracker
 * association (#28): an `mkdir` lock directory holding a file named after the holder's pid.
 *
 * The pid file's CONTENT is the holder's identity, so a contender can tell a recycled pid from its
 * holder instead of reading a corpse as a live owner. The file's mtime is the heartbeat: an owner
 * this machine cannot verify is honoured while it beats and reclaimed once it stops (#28).
 */
import { promises as fs } from 'node:fs';
import { ownLeaseOwner, verifyLeaseOwner, type LeaseOwnerIdentity } from './lease-owner.ts';

/** Quiet for longer than this, an unverifiable holder is nobody (#28). */
export const DIRECTORY_LOCK_STALE_MS = 60_000;
const HEARTBEAT_MS = 15_000;
const MAX_ATTEMPTS = 100;
const RETRY_MS = 20;

export interface DirectoryLockOptions {
  staleMs?: number;
  /** One line per reclaimed lock, naming the lock and the reason (#28). */
  onReclaim?: (message: string) => void;
  /** Test seam: the identity written into the lock. */
  identity?: LeaseOwnerIdentity & { pid?: number };
}

/** What a lock directory says about its holder right now; `owner` is absent while it names none. */
interface LockState {
  mtimeMs: number;
  /** The pid file's mtime: the heartbeat clock. */
  heldSinceMs: number;
  owner?: { pid: number } & LeaseOwnerIdentity;
}

function nameOf(lockPath: string): string {
  return lockPath.slice(Math.max(lockPath.lastIndexOf('/'), lockPath.lastIndexOf('\\')) + 1);
}

function identityOf(raw: string): LeaseOwnerIdentity {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const identity: LeaseOwnerIdentity = {};
    for (const key of ['start', 'boot', 'host', 'pidNamespace'] as const) {
      if (typeof parsed[key] === 'string' && parsed[key]) identity[key] = parsed[key] as string;
    }
    return identity;
  } catch {
    return {};
  }
}

/** The lock's state, or `undefined` for a directory this protocol does not describe at all. */
async function readLockState(lockPath: string): Promise<LockState | undefined> {
  const stat = await fs.lstat(lockPath).catch(() => null);
  if (!stat) return undefined;
  const owners = await fs.readdir(lockPath).catch(() => [] as string[]);
  if (owners.length === 0) return { mtimeMs: stat.mtimeMs, heldSinceMs: stat.mtimeMs };
  if (owners.length !== 1 || !/^[1-9][0-9]*$/.test(owners[0]!)) return undefined;
  const holder = `${lockPath}/${owners[0]}`;
  const held = await fs.stat(holder).catch(() => null);
  if (!held) return undefined;
  const raw = await fs.readFile(holder, 'utf8').catch(() => '');
  return { mtimeMs: stat.mtimeMs, heldSinceMs: held.mtimeMs, owner: { pid: Number(owners[0]), ...identityOf(raw) } };
}

/**
 * May the contender take this lock? `false` authorizes a reclaim, `true` means wait, and
 * `undefined` means the directory says nothing yet. An EMPTY directory younger than the stale
 * window is held whatever happens: that is a holder mid-claim, which has not published its name
 * and so cannot be judged at all.
 */
async function judge(lockPath: string, staleMs: number): Promise<boolean | undefined> {
  const state = await readLockState(lockPath);
  if (!state) return undefined;
  if (!state.owner) return Date.now() - state.mtimeMs < staleMs;
  return verifyLeaseOwner(state.owner, {
    heldSinceMs: state.heldSinceMs, nowMs: Date.now(), staleMs,
  }).held;
}

/**
 * Runs `action` under `lockPath`, reclaiming a lock whose owner is gone or provably a different
 * process, and never one it cannot verify while its heartbeat is fresh (#28).
 *
 * Reclaiming renames the stale directory to a tombstone before removing it: only one contender can
 * win that rename, so two of them cannot each delete the other's fresh lock and both go on believing
 * they hold it. The judgement is taken twice — once to decide, once after the rename — so a holder
 * that arrived in between is never taken from.
 */
export async function withDirectoryLock<T>(
  lockPath: string,
  action: () => Promise<T>,
  options: DirectoryLockOptions = {},
): Promise<T> {
  const staleMs = options.staleMs ?? DIRECTORY_LOCK_STALE_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.mkdir(lockPath, { mode: 0o700 });
      const pidFile = `${lockPath}/${process.pid}`;
      const identity = options.identity ?? ownLeaseOwner();
      try {
        await fs.writeFile(pidFile, identity ? JSON.stringify({ ...identity, pid: process.pid }) : '', { flag: 'wx', mode: 0o600 });
      } catch (error) {
        await fs.rmdir(lockPath).catch(() => undefined);
        throw error;
      }
      const beat = heartbeat(pidFile);
      try { return await action(); } finally { await release(lockPath, pidFile, beat); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= MAX_ATTEMPTS) throw error;
      const verdict = await judge(lockPath, staleMs);
      if (verdict === false) {
        const reason = await reclaim(lockPath, staleMs);
        if (reason) options.onReclaim?.(`reclaimed ${nameOf(lockPath)}: ${reason}`);
      }
      await new Promise(resolve => setTimeout(resolve, RETRY_MS));
    }
  }
}

/** Keeps the holder's heartbeat fresh; a lock that stops being ours simply stops beating. */
function heartbeat(pidFile: string): NodeJS.Timeout {
  const timer = setInterval(() => {
    fs.stat(pidFile).then(() => fs.utimes(pidFile, new Date(), new Date())).catch(() => undefined);
  }, HEARTBEAT_MS);
  timer.unref?.();
  return timer;
}

async function release(lockPath: string, pidFile: string, beat: NodeJS.Timeout): Promise<void> {
  clearInterval(beat);
  // A cleanup failure must not turn a committed action into a reported failure.
  await fs.unlink(pidFile).catch(() => undefined);
  await fs.rmdir(lockPath).catch(() => undefined);
}

/** The reason this contender took the lock, or `undefined` when somebody else got there first. */
async function reclaim(lockPath: string, staleMs: number): Promise<string | undefined> {
  const before = await readLockState(lockPath);
  if (!before) return undefined;
  const verdict = before.owner
    ? verifyLeaseOwner(before.owner, { heldSinceMs: before.heldSinceMs, nowMs: Date.now(), staleMs })
    : { held: false, reason: 'its holder died before it named itself' };
  if (verdict.held) return undefined;
  const tombstone = `${lockPath}.reclaimed-${process.pid}-${Date.now()}`;
  try { await fs.rename(lockPath, tombstone); } catch { return undefined; }
  // The name may have been refilled between the judgement and the rename: that directory belongs to
  // a contender that won, so it goes back rather than being removed out from under it.
  const after = await readLockState(tombstone);
  if (after?.owner?.pid !== before.owner?.pid) {
    await fs.rename(tombstone, lockPath).catch(() => undefined);
    return undefined;
  }
  await fs.rm(tombstone, { recursive: true, force: true });
  return verdict.reason;
}