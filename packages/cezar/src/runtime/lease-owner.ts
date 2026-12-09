/**
 * Who holds a cross-process lease, and whether a contender may take it over (#28).
 *
 * A bare pid is not an identity: after a container restart the new server is frequently the very
 * pid the dead one recorded, so a pid-alive check reads a corpse as a live holder and blocks the
 * poll and every mutation for as long as that pid lives. This module decides from the evidence a
 * lock can actually carry — pid, process start token, boot id, host and pid namespace — and is
 * fail-closed everywhere else, on the terms of `webhooks/ownership.ts` `alive()`.
 */
import { bootIsStableId, ownLeaseIdentitySync, processStartSync, type StartProbe, type SyncLeaseIdentity } from './process-identity.ts';

/** The owner a lock names. `start` and beyond are what tells a recycled pid from its holder. */
export interface LeaseOwner {
  pid: number;
  start?: string;
  boot?: string;
  host?: string;
  pidNamespace?: string;
}

/** The identity half of a `LeaseOwner`: what a lock record carries about a pid it found. */
export type LeaseOwnerIdentity = Omit<LeaseOwner, 'pid'>;

/** `held: false` authorizes the caller to reclaim; `reason` names why, for the reclaim log line. */
export interface LeaseVerdict { held: boolean; reason: string }

export interface LeaseOwnerOptions {
  /** The lock metadata's own mtime: the heartbeat clock a holder keeps alive. */
  heldSinceMs: number;
  nowMs: number;
  /** How long an unverifiable owner is honoured without a heartbeat. */
  staleMs: number;
  /** Test seam: the liveness probe the pid-only rule used (#983). */
  processAlive?: (pid: number) => boolean;
  /** Test seam: this process's identity. */
  own?: SyncLeaseIdentity | undefined;
}

/** Death needs proof; `EPERM` means the pid exists and belongs to somebody else, as before (#983). */
function pidMayBeAlive(pid: number, probe: StartProbe): boolean {
  if (probe.known) return probe.start !== undefined;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** This process's identity as lock metadata, or undefined where none can be proven synchronously. */
export function ownLeaseOwner(): LeaseOwner | undefined {
  const own = ownLeaseIdentitySync();
  return own && { ...own };
}

/**
 * May a contender take this lock? Only two facts authorize a takeover: the recorded owner is
 * provably gone, or the evidence proves the recorded pid is a DIFFERENT process now (same kernel,
 * same namespace, a different start token) or a different boot. A foreign host, namespace or an
 * unreadable probe proves nothing — there it degrades to the heartbeat's age, so a live owner that
 * heartbeats is never stolen from and one that died unblocks within `staleMs`.
 */
export function verifyLeaseOwner(owner: LeaseOwner, options: LeaseOwnerOptions): LeaseVerdict {
  const own = options.own === undefined ? ownLeaseIdentitySync() : options.own;
  const probe = processStartSync(owner.pid);
  const alive = options.processAlive ? options.processAlive(owner.pid) : pidMayBeAlive(owner.pid, probe);
  if (!alive) return { held: false, reason: `its owner (pid ${owner.pid}) is gone` };
  const differentBoot = Boolean(owner.boot && own?.boot)
    && bootIsStableId(owner.boot!) && bootIsStableId(own!.boot) && owner.boot !== own!.boot;
  if (differentBoot) return { held: false, reason: `its owner (pid ${owner.pid}) recorded a different boot` };
  // A start token means something only inside one kernel, one pid namespace and one host, and a
  // namespace inode is only as good as the boot it was read on. A record that names a different
  // host, boot or namespace — or none of them — is a guess, so it degrades to its heartbeat.
  const sameKernel = Boolean(owner.host && own?.host && owner.host === own.host)
    && Boolean(owner.boot && own?.boot && owner.boot === own.boot)
    && Boolean(owner.pidNamespace && own?.pidNamespace && owner.pidNamespace === own.pidNamespace);
  if (sameKernel && owner.start !== undefined && probe.known && probe.start !== undefined) {
    if (probe.start !== owner.start) return { held: false, reason: `pid ${owner.pid} is a different process now` };
    return { held: true, reason: `its owner (pid ${owner.pid}) is live` };
  }
  const ageMs = Math.max(0, options.nowMs - options.heldSinceMs);
  return ageMs < options.staleMs
    ? { held: true, reason: `its owner (pid ${owner.pid}) cannot be verified and is still fresh` }
    : { held: false, reason: `its owner (pid ${owner.pid}) cannot be verified and has not heartbeated` };
}