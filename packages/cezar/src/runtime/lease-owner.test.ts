import { describe, expect, it } from 'vitest';
import { ownLeaseIdentitySync } from './process-identity.ts';
import { verifyLeaseOwner, type LeaseOwner } from './lease-owner.ts';

const own = ownLeaseIdentitySync();
/** The start token, the boot id and the namespace only mean something where a platform probe exists. */
const identityProbeAvailable = Boolean(own) && process.platform === 'linux';
const linuxOnly = (name: string, body: () => void) => (identityProbeAvailable ? it : it.skip)(name, body);
const FOREIGN_NAMESPACE = 'pid:[12345]';

function verdict(owner: LeaseOwner, staleMs = 60_000, heldSinceMs = Date.now()) {
  return verifyLeaseOwner(owner, { heldSinceMs, nowMs: Date.now(), staleMs, own });
}

describe('lease owner identity', () => {
  it('reclaims a lock whose owner is gone, however fresh the lock looks', () => {
    const result = verdict({ pid: 999_999_999, start: '1', boot: '2', host: '3', pidNamespace: '4' }, 10 * 60_000, Date.now());
    expect(result.held).toBe(false);
    expect(result.reason).toContain('999999999');
  });

  it('treats a pid nobody recorded an identity for as unverifiable, never as proof of death', () => {
    expect(verdict({ pid: process.pid }).held).toBe(true);
  });

  it('honours an unverifiable owner while it beats, and reclaims it once it stops', () => {
    const owner: LeaseOwner = { pid: process.pid, pidNamespace: FOREIGN_NAMESPACE };
    expect(verifyLeaseOwner(owner, { heldSinceMs: Date.now(), nowMs: Date.now(), staleMs: 60_000, own }).held).toBe(true);
    expect(verifyLeaseOwner(owner, { heldSinceMs: Date.now() - 120_000, nowMs: Date.now(), staleMs: 60_000, own }).held).toBe(false);
  });

  it("lets a caller's liveness probe answer for a pid this platform cannot read", () => {
    const alive = verifyLeaseOwner({ pid: 4242 }, { heldSinceMs: Date.now(), nowMs: Date.now(), staleMs: 60_000, own, processAlive: () => true });
    const gone = verifyLeaseOwner({ pid: 4242 }, { heldSinceMs: Date.now(), nowMs: Date.now(), staleMs: 60_000, own, processAlive: () => false });
    expect(alive.held).toBe(true);
    expect(gone.held).toBe(false);
  });

  linuxOnly('reclaims a lock whose pid is a different process now, however fresh the lock looks', () => {
    const recycled = { pid: process.pid, start: 'not-when-this-process-started', boot: own!.boot, host: own!.host, pidNamespace: own!.pidNamespace };
    const result = verdict(recycled, 10 * 60_000, Date.now());
    expect(result.held).toBe(false);
    expect(result.reason).toContain(String(process.pid));
  });

  linuxOnly('honours the lock of the process whose start time it recorded', () => {
    expect(verdict({ pid: process.pid, start: own!.start, boot: own!.boot, host: own!.host, pidNamespace: own!.pidNamespace }).held).toBe(true);
  });

  linuxOnly('reclaims a lock that names an earlier boot, and honours one from this boot', () => {
    const earlierBoot = { pid: process.pid, boot: '00000000-0000-0000-0000-000000000000', host: own!.host, pidNamespace: own!.pidNamespace };
    expect(verdict(earlierBoot).held).toBe(false);
    expect(verdict({ pid: process.pid, boot: own!.boot, host: own!.host }).held).toBe(true);
  });

  linuxOnly('waits on a lock that names another namespace instead of assuming it is ours to take', () => {
    const foreign = { pid: process.pid, boot: own!.boot, host: own!.host, pidNamespace: FOREIGN_NAMESPACE };
    expect(verifyLeaseOwner(foreign, { heldSinceMs: Date.now(), nowMs: Date.now(), staleMs: 60_000, own }).held).toBe(true);
    expect(verdict(foreign, 60_000, Date.now() - 120_000).held).toBe(false);
    expect(verdict({ pid: process.pid, host: 'another-machine', boot: own!.boot }).held).toBe(true);
  });

  linuxOnly('compares start tokens only inside one boot and one namespace', () => {
    const start = own!.start;
    // A record that names neither, or names a kernel that is not this one, is never judged on its
    // start time: the token would be a guess about somebody else's process.
    const noBoot = { pid: process.pid, start, pidNamespace: own!.pidNamespace };
    const otherKernel = { pid: process.pid, start, host: own!.host, boot: own!.boot, pidNamespace: FOREIGN_NAMESPACE };
    const otherHost = { pid: process.pid, start, host: 'another-machine', boot: own!.boot, pidNamespace: own!.pidNamespace };
    expect(verdict(noBoot, 60_000, Date.now() - 120_000).held).toBe(false);
    expect(verdict(noBoot).held).toBe(true);
    expect(verdict(otherKernel).held).toBe(true);
    expect(verdict(otherHost).held).toBe(true);
    expect(verdict(unprobeable()).held).toBe(false);
  });
});

function unprobeable(): LeaseOwner {
  return { pid: 999_999_999, start: own!.start };
}