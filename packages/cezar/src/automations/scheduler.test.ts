import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutomationStore } from './store.ts';
import { GithubPoller, MAX_SATURATED_SEARCH_PAGES } from './github-poller.ts';
import { ProjectAutomationScheduler, WorkspaceAutomationScheduler, type ProjectAutomationHandle } from './scheduler.ts';
import type { GithubAutomationDefinition } from './types.ts';

const dirs: string[] = [];
afterEach(async () => Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))));
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'cezar-scheduler-')); dirs.push(dir);
  const store = AutomationStore.open(dir);
  const definition = store.create({ name: 'Issues', enabled: true, events: ['issue.opened'], intervalSeconds: 300, filters: { lookbackDays: 7, maxRecords: 25 }, task: { prompt: 'Review' } }, 'one') as GithubAutomationDefinition;
  return { store, definition };
}
const candidate = { eventId: 'event', event: 'issue.opened' as const, timestamp: '2026-07-26T02:00:00.000Z', tieBreaker: 'I', repo: 'acme/demo', nodeId: 'I', number: 7, title: 'Issue', url: 'https://github.com/acme/demo/issues/7', author: 'alice', assignees: [], labels: [] };
const reviewCandidate = {
  ...candidate,
  repo: 'acme/demo',
  nodeId: 'PR_one',
  number: 8,
  title: 'Review me',
  url: 'https://github.com/acme/demo/pull/8',
  author: 'alice',
  assignees: [],
  labels: [],
};

describe('ProjectAutomationScheduler', () => {
  it('previews without cursor, receipt, or launch mutation', async () => {
    const { store, definition } = await setup();
    const launch = vi.fn(async () => ({ runId: 'run' }));
    const scheduler = new ProjectAutomationScheduler({ projectId: 'p', timeZone: 'UTC', store, github: { owner: 'acme', repo: 'demo', poller: { poll: async () => ({ candidates: [candidate], truncated: false, pages: 1 }) } as never }, launch });
    await scheduler.check(definition, 'preview');
    expect(store.state(definition.id)).toBeUndefined();
    expect(store.receipts()).toEqual([]);
    expect(launch).not.toHaveBeenCalled();
    expect(store.logs({ automationId: definition.id })[0]).toMatchObject({
      result: 'preview',
      reason: 'Bounded preview found 1 match; no tasks were launched.',
    });
  });

  it('hands every merged or closed PR a poll saw to onPullRequestClosed', async () => {
    const { store, definition } = await setup();
    const onPullRequestClosed = vi.fn();
    const candidates = [
      candidate,
      { ...reviewCandidate, event: 'pull_request.merged' as const, eventId: 'merged' },
      { ...reviewCandidate, number: 9, event: 'pull_request.closed' as const, eventId: 'closed' },
    ];
    const scheduler = new ProjectAutomationScheduler({ projectId: 'p', timeZone: 'UTC', store, github: { owner: 'acme', repo: 'demo', poller: { poll: async () => ({ candidates, truncated: false, pages: 1 }) } as never, onPullRequestClosed }, launch: async () => ({ runId: 'run' }) });
    await scheduler.check(definition, 'preview');
    expect(onPullRequestClosed.mock.calls).toEqual([[8, 'merged'], [9, 'closed']]);
  });

  it('reserves before launch and deduplicates the overlap window', async () => {
    const { store, definition } = await setup();
    const launch = vi.fn(async () => ({ runId: 'run' }));
    const scheduler = new ProjectAutomationScheduler({ projectId: 'p', timeZone: 'UTC', store, github: { owner: 'acme', repo: 'demo', poller: { poll: async () => ({ candidates: [candidate], truncated: false, pages: 1 }) } as never }, launch });
    await scheduler.check(definition);
    await scheduler.check(definition);
    await scheduler.check(definition);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(store.latestReceipts().get('one:event')).toMatchObject({ status: 'launched', runId: 'run' });
    // A re-read of the handled item logs once, not once per poll, in plain words.
    const duplicates = store.logs({ automationId: definition.id, result: 'duplicate' });
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]?.reason).toBe('Already handled: a task was already started for this event.');
  });

  it('deduplicates review-request bursts that straddle two polls', async () => {
    const { store, definition } = await setup();
    const reviewDefinition = {
      ...definition,
      events: ['pull_request.review_requested', 'pull_request.rereview_requested'],
    } satisfies GithubAutomationDefinition;
    const first = {
      ...reviewCandidate,
      eventId: 'acme/demo:PR_one:pull_request.rereview_requested:RRE_one',
      event: 'pull_request.rereview_requested' as const,
      timestamp: '2026-07-26T02:00:21.000Z',
      tieBreaker: 'RRE_one:rereview',
      reviewer: 'patzick',
    };
    const second = {
      ...reviewCandidate,
      eventId: 'acme/demo:PR_one:pull_request.review_requested:RRE_two',
      event: 'pull_request.review_requested' as const,
      timestamp: '2026-07-26T02:00:35.000Z',
      tieBreaker: 'RRE_two',
      reviewer: 'mkucmus',
    };
    const polls = [first, second];
    const launch = vi.fn(async () => ({ runId: `run-${launch.mock.calls.length + 1}` }));
    const scheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: {
        owner: 'acme',
        repo: 'demo',
        poller: {
          poll: async () => {
            const next = polls.shift()!;
            return {
              candidates: [next],
              cursor: { timestamp: next.timestamp, tieBreaker: next.tieBreaker },
              truncated: false,
              pages: 1,
            };
          },
        } as never,
      },
      launch,
    });
    await scheduler.check(reviewDefinition);
    await scheduler.check(reviewDefinition);
    expect(launch).toHaveBeenCalledTimes(1);
    expect([...store.latestReceipts().values()]).toHaveLength(1);
    expect(store.logs({ automationId: definition.id, result: 'duplicate' })[0]).toMatchObject({
      event: 'pull_request.review_requested',
      githubNumber: 8,
      reason: 'Already handled: a review was already requested on this pull request.',
    });
  });

  it('launches one task per issue when opened and labeled events fire together', async () => {
    const { store, definition } = await setup();
    const issueDefinition = {
      ...definition,
      events: ['issue.opened', 'issue.labeled'],
    } satisfies GithubAutomationDefinition;
    const opened = { ...candidate, eventId: 'acme/demo:I:issue.opened:2026-07-26T02:00:00.000Z', timestamp: '2026-07-26T02:00:00.000Z' };
    const labeled = { ...candidate, eventId: 'acme/demo:I:issue.labeled:L1', event: 'issue.labeled' as const, timestamp: '2026-07-26T02:00:04.000Z', tieBreaker: 'L1', changedLabel: 'ready-for-agent', labels: ['ready-for-agent'] };
    let call = 0;
    const launch = vi.fn(async () => ({ runId: `run-${++call}` }));
    const scheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: { owner: 'acme', repo: 'demo', poller: { poll: async () => ({ candidates: [opened, labeled], cursor: { timestamp: labeled.timestamp, tieBreaker: labeled.tieBreaker }, truncated: false, pages: 1 }) } as never },
      launch,
    });
    await scheduler.check(issueDefinition);
    expect(launch).toHaveBeenCalledTimes(1);
    expect([...store.latestReceipts().values()]).toHaveLength(1);
    expect(store.logs({ automationId: definition.id, result: 'duplicate' })[0]).toMatchObject({
      event: 'issue.labeled',
      githubNumber: 7,
      reason: 'A durable receipt already exists for this automation and issue event burst.',
    });
  });

  it('deduplicates an issue label event that lands in a later poll inside the burst window', async () => {
    const { store, definition } = await setup();
    const issueDefinition = {
      ...definition,
      events: ['issue.opened', 'issue.labeled'],
    } satisfies GithubAutomationDefinition;
    const opened = { ...candidate, eventId: 'acme/demo:I:issue.opened:2026-07-26T02:00:00.000Z', timestamp: '2026-07-26T02:00:00.000Z' };
    const labeled = { ...candidate, eventId: 'acme/demo:I:issue.labeled:L1', event: 'issue.labeled' as const, timestamp: '2026-07-26T02:01:30.000Z', tieBreaker: 'L1', changedLabel: 'ready-for-agent', labels: ['ready-for-agent'] };
    const polls = [[opened], [labeled]];
    let call = 0;
    const launch = vi.fn(async () => ({ runId: `run-${++call}` }));
    const scheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: { owner: 'acme', repo: 'demo', poller: { poll: async () => {
        const batch = polls.shift()!;
        return { candidates: batch, cursor: { timestamp: batch.at(-1)!.timestamp, tieBreaker: batch.at(-1)!.tieBreaker }, truncated: false, pages: 1 };
      } } as never },
      launch,
    });
    await scheduler.check(issueDefinition);
    await scheduler.check(issueDefinition);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('launches a relabel of the same issue after the burst window has passed', async () => {
    const { store, definition } = await setup();
    const issueDefinition = {
      ...definition,
      events: ['issue.opened', 'issue.labeled'],
    } satisfies GithubAutomationDefinition;
    const opened = { ...candidate, eventId: 'acme/demo:I:issue.opened:2026-07-26T02:00:00.000Z', timestamp: '2026-07-26T02:00:00.000Z' };
    const relabeled = { ...candidate, eventId: 'acme/demo:I:issue.labeled:L2', event: 'issue.labeled' as const, timestamp: '2026-07-26T02:10:00.000Z', tieBreaker: 'L2', changedLabel: 'ready-for-agent', labels: ['ready-for-agent'] };
    const polls = [[opened], [relabeled]];
    let call = 0;
    const launch = vi.fn(async () => ({ runId: `run-${++call}` }));
    const scheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: { owner: 'acme', repo: 'demo', poller: { poll: async () => {
        const batch = polls.shift()!;
        return { candidates: batch, cursor: { timestamp: batch.at(-1)!.timestamp, tieBreaker: batch.at(-1)!.tieBreaker }, truncated: false, pages: 1 };
      } } as never },
      launch,
    });
    await scheduler.check(issueDefinition);
    await scheduler.check(issueDefinition);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('does not deduplicate two different issues in the same burst', async () => {
    const { store, definition } = await setup();
    const other = { ...candidate, eventId: 'acme/demo:I2:issue.opened:2026-07-26T02:00:01.000Z', nodeId: 'I2', number: 8, tieBreaker: 'I2', timestamp: '2026-07-26T02:00:01.000Z', url: 'https://github.com/acme/demo/issues/8' };
    let call = 0;
    const launch = vi.fn(async () => ({ runId: `run-${++call}` }));
    const scheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: { owner: 'acme', repo: 'demo', poller: { poll: async () => ({ candidates: [candidate, other], truncated: false, pages: 1 }) } as never },
      launch,
    });
    await scheduler.check(definition);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('allows a later review request on the same PR after the poll interval window', async () => {
    const { store, definition } = await setup();
    const reviewDefinition = {
      ...definition,
      events: ['pull_request.review_requested'],
    } satisfies GithubAutomationDefinition;
    const first = {
      ...reviewCandidate,
      eventId: 'acme/demo:PR_one:pull_request.review_requested:RRE_one',
      event: 'pull_request.review_requested' as const,
      timestamp: '2026-07-26T02:00:00.000Z',
      tieBreaker: 'RRE_one',
      reviewer: 'patzick',
    };
    const second = {
      ...reviewCandidate,
      eventId: 'acme/demo:PR_one:pull_request.review_requested:RRE_two',
      event: 'pull_request.review_requested' as const,
      timestamp: '2026-07-26T02:06:00.000Z',
      tieBreaker: 'RRE_two',
      reviewer: 'mkucmus',
    };
    const polls = [first, second];
    const launch = vi.fn(async () => ({ runId: `run-${launch.mock.calls.length + 1}` }));
    const scheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: {
        owner: 'acme',
        repo: 'demo',
        poller: {
          poll: async () => {
            const next = polls.shift()!;
            return {
              candidates: [next],
              cursor: { timestamp: next.timestamp, tieBreaker: next.tieBreaker },
              truncated: false,
              pages: 1,
            };
          },
        } as never,
      },
      launch,
    });
    await scheduler.check(reviewDefinition);
    await scheduler.check(reviewDefinition);
    expect(launch).toHaveBeenCalledTimes(2);
    expect([...store.latestReceipts().values()]).toHaveLength(2);
  });

  it('does not advance the cursor on failure and applies bounded backoff', async () => {
    const { store, definition } = await setup();
    store.setState(definition.id, (current) => ({ ...current, cursor: { timestamp: '2026-07-26T01:00:00.000Z' } }));
    const scheduler = new ProjectAutomationScheduler({ projectId: 'p', timeZone: 'UTC', store, github: { owner: 'acme', repo: 'demo', poller: { poll: async () => { throw new Error('rate limited'); } } as never }, launch: async () => ({ runId: 'unused' }) });
    await expect(scheduler.check(definition)).rejects.toThrow('rate limited');
    expect(store.state(definition.id)?.cursor?.timestamp).toBe('2026-07-26T01:00:00.000Z');
    expect(store.state(definition.id)).toMatchObject({ consecutiveFailures: 1, backoffUntil: expect.any(String) });
  });

  it('logs the poll it skipped when another process holds the lease, and re-arms one interval out (#983)', async () => {
    const { store, definition } = await setup();
    const held = store.acquireLease();
    expect(held).toBeDefined();
    const poll = vi.fn(async () => ({ candidates: [], truncated: false, pages: 1 }));
    const scheduler = new ProjectAutomationScheduler({ projectId: 'p', timeZone: 'UTC', store, github: { owner: 'acme', repo: 'demo', poller: { poll } as never }, launch: async () => ({ runId: 'unused' }) });
    const before = Date.now();
    await expect(scheduler.check(definition)).rejects.toThrow('lease is held by another process');
    expect(poll).not.toHaveBeenCalled();
    // The poll that did not happen is on the record, instead of ten silent minutes.
    expect(store.logs({ automationId: definition.id })[0]).toMatchObject({
      result: 'skipped',
      reason: 'automation polling lease is held by another process',
    });
    const state = store.state(definition.id)!;
    expect(Date.parse(state.nextCheckAt!)).toBeGreaterThanOrEqual(before + definition.intervalSeconds * 1_000);
    // A busy lease is not the automation being broken: no failure counter, no exponential backoff.
    expect(state.consecutiveFailures).toBeUndefined();
    expect(state.backoffUntil).toBeUndefined();
    held?.release();
  });

  it('logs a contended lease in preview mode without writing state', async () => {
    const { store, definition } = await setup();
    const held = store.acquireLease();
    const scheduler = new ProjectAutomationScheduler({ projectId: 'p', timeZone: 'UTC', store, github: { owner: 'acme', repo: 'demo', poller: { poll: async () => ({ candidates: [], truncated: false, pages: 1 }) } as never }, launch: async () => ({ runId: 'unused' }) });
    await expect(scheduler.check(definition, 'preview')).rejects.toThrow('lease is held by another process');
    expect(store.logs({ automationId: definition.id })[0]).toMatchObject({ result: 'skipped' });
    expect(store.state(definition.id)).toBeUndefined();
    held?.release();
  });

  it('starts provider discovery from the durable cursor overlap', async () => {
    const { store, definition } = await setup();
    store.setState(definition.id, (current) => ({
      ...current,
      cursor: { timestamp: '2026-07-26T01:00:00.000Z' },
    }));
    const poll = vi.fn(async () => ({ candidates: [], truncated: false, pages: 1 }));
    const scheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: { owner: 'acme', repo: 'demo', poller: { poll } as never },
      launch: async () => ({ runId: 'unused' }),
    });
    await scheduler.check(definition);
    expect(poll).toHaveBeenCalledWith('acme', 'demo', definition, {
      since: '2026-07-26T00:58:00.000Z',
      // The durable cursor travels with the poll, so a saturated band stops spending its budget
      // re-reading the overlap it has already seen (#29).
      through: { timestamp: '2026-07-26T01:00:00.000Z' },
      maxPages: MAX_SATURATED_SEARCH_PAGES,
    });
  });

  it('advances through scanned non-matches without moving a cursor backwards', async () => {
    const { store, definition } = await setup();
    store.setState(definition.id, (current) => ({
      ...current,
      cursor: { timestamp: '2026-07-26T01:00:00.000Z', tieBreaker: 'current' },
    }));
    const scheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: {
        owner: 'acme',
        repo: 'demo',
        poller: {
          poll: async () => ({
            candidates: [],
            truncated: false,
            pages: 1,
            cursor: { timestamp: '2026-07-26T02:00:00.000Z', tieBreaker: 'scanned' },
          }),
        } as never,
      },
      launch: async () => ({ runId: 'unused' }),
    });
    await scheduler.check(definition);
    expect(store.state(definition.id)?.cursor).toEqual({
      timestamp: '2026-07-26T02:00:00.000Z',
      tieBreaker: 'scanned',
    });
  });
});

/**
 * #982: once the 120-second overlap band alone holds `maxRecords` events, every poll spends its
 * whole budget re-reading them, hands back the cursor it was given, and the next interval asks the
 * identical question. These tests pin the escape and its cost.
 */
describe('ProjectAutomationScheduler — a saturated overlap band (#982)', () => {
  /** An ordered run of observations, drained exactly the way `GithubPoller.poll()` drains one. */
  function fakePoller(run: Array<{ timestamp: string; tieBreaker: string }>) {
    const poll = vi.fn(async (
      _owner: string,
      _repo: string,
      _definition: unknown,
      options: { since?: string; maxRecords?: number; through?: { timestamp: string; tieBreaker?: string } } = {},
    ) => {
      const budget = options.maxRecords ?? 25;
      const window = run.filter((entry) => (!options.since || entry.timestamp >= options.since)
        // Honour the durable cursor the way `GithubPoller.poll()` does, so a stub cannot invent a
        // freeze the real poller no longer has (#29). Compared by timestamp AND tie-breaker, because
        // the band's records all share one second.
        && (!options.through || (entry.timestamp > options.through.timestamp
          || (entry.timestamp === options.through.timestamp
            && entry.tieBreaker > (options.through.tieBreaker ?? '')))));
      const evaluated = window.slice(0, budget);
      return {
        candidates: [],
        truncated: window.length > budget,
        pages: 1,
        cursor: evaluated.at(-1),
      };
    });
    return { poll };
  }

  /** `count` label events written into the same second — the reporter's grooming automation. */
  const band = (count: number, timestamp = '2026-09-10T15:12:30.000Z') =>
    Array.from({ length: count }, (_, index) => ({ timestamp, tieBreaker: `band-${String(index).padStart(3, '0')}` }));

  /** An automation parked on `cursor` — by default the run's last record, so a short prefix of
   *  the band can never reach past it. */
  async function pinnedAt(
    run: Array<{ timestamp: string; tieBreaker: string }>,
    cursor: { timestamp: string; tieBreaker: string } = run.at(-1)!,
  ) {
    const { store, definition } = await setup();
    store.setState(definition.id, (current) => ({ ...current, cursor }));
    const poller = fakePoller(run);
    const scheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: { owner: 'acme', repo: 'demo', poller: poller as never },
      launch: async () => ({ runId: 'unused' }),
    });
    return { store, definition, scheduler, poller, cursor };
  }

  /**
   * The band's own records are the overlap this poll has already seen, so with the durable cursor
   * passed to the poller (#29) the hours-later record is the next thing to read and the 25-record
   * budget reaches it in one call. What is left of #982 is the ladder for a band with records BEHIND
   * the cursor too — see the test below.
   */
  it('reads past the band in one poll now that the overlap is no longer re-read', async () => {
    const beyond = { timestamp: '2026-09-11T09:31:09.000Z', tieBreaker: 'beyond' };
    // 30 label events in one second plus an hours-later record the 25-record budget never reaches.
    const { store, definition, scheduler, poller } = await pinnedAt([...band(30), beyond], band(30).at(-1)!);

    await scheduler.check(definition);

    expect(poller.poll.mock.calls.map((call) => (call[3] as { maxRecords?: number }).maxRecords))
      .toEqual([undefined]);
    expect(store.state(definition.id)?.cursor).toEqual(beyond);
    expect(store.state(definition.id)?.pinnedCursor).toBeUndefined();
    expect(store.state(definition.id)?.stalledAt).toBeUndefined();
    expect(store.logs({ automationId: definition.id })[0]?.reason).toBe('Scheduled check completed.');
  });

  /**
   * The ladder is still what carries a poll across a band bigger than any one budget: 150 records
   * that are ALL new sit past the cursor, so the 25-record budget cannot pass them and the scheduler
   * doubles to 50 and 100 to get as far as it can.
   */
  it('climbs the ladder to the 100-record ceiling when the band is bigger than the budget', async () => {
    const { store, definition, scheduler, poller } = await pinnedAt(band(150), { timestamp: '2026-09-10T15:10:00.000Z', tieBreaker: 'before-the-band' });

    await scheduler.check(definition);

    expect(poller.poll.mock.calls.map((call) => (call[3] as { maxRecords?: number }).maxRecords))
      .toEqual([undefined, 50, 100]);
    expect(store.state(definition.id)?.cursor).toEqual(band(150)[99]);
    expect(store.logs({ automationId: definition.id })[0]?.reason)
      .toContain('holds 100 or more records');
  });

  /**
   * The marker retires when the cursor moves, which is the whole of #29's fix: a saturated band no
   * longer pins the cursor forever, so every interval pays the ladder and the backlog drains instead
   * of the automation freezing at its first saturated record.
   */
  it('pays the ladder again next interval instead of freezing on a saturated band', async () => {
    const { store, definition, scheduler, poller } = await pinnedAt(band(150), { timestamp: '2026-09-10T15:10:00.000Z', tieBreaker: 'before-the-band' });

    await scheduler.check(definition);
    expect(poller.poll.mock.calls.map((call) => (call[3] as { maxRecords?: number }).maxRecords))
      .toEqual([undefined, 50, 100]);
    // 100 records read, so the backlog is named rather than dropped silently.
    expect(store.state(definition.id)?.stalledAt).toBeDefined();
    // The marker has to survive the state file's own schema, not just the in-memory copy.
    expect(AutomationStore.open(store.dataDir).state(definition.id)?.stalledAt).toBeDefined();

    poller.poll.mockClear();
    await scheduler.check(definition);
    // The cursor moved off the band's head, so the next poll climbs again and the backlog shrinks:
    // 50 records now sit past the cursor and the 25-record budget cannot pass them.
    expect(poller.poll.mock.calls.map((call) => (call[3] as { maxRecords?: number }).maxRecords))
      .toEqual([undefined, 50]);
    expect(store.state(definition.id)?.cursor).toEqual(band(150)[149]);
  });

  it('clears the stall marker once the cursor finally moves past the band', async () => {
    const { store, definition, scheduler, poller } = await pinnedAt(band(150), { timestamp: '2026-09-10T15:10:00.000Z', tieBreaker: 'before-the-band' });
    await scheduler.check(definition);
    expect(store.state(definition.id)?.stalledAt).toBeDefined();

    const freed = { timestamp: '2026-09-11T09:31:09.000Z', tieBreaker: 'freed' };
    poller.poll.mockResolvedValue({ candidates: [], truncated: false, pages: 1, cursor: freed });
    poller.poll.mockClear();
    await scheduler.check(definition);

    expect(store.state(definition.id)?.cursor).toEqual(freed);
    expect(store.state(definition.id)?.pinnedCursor).toBeUndefined();
    expect(store.state(definition.id)?.stalledAt).toBeUndefined();
  });

  it('climbs again after the operator narrows the filter the stalled log told them to narrow', async () => {
    const { store, definition, scheduler } = await pinnedAt(band(150), { timestamp: '2026-09-10T15:10:00.000Z', tieBreaker: 'before-the-band' });
    await scheduler.check(definition);
    expect(store.state(definition.id)?.stalledAt).toBeDefined();

    // The remediation the stalled row prescribes: narrow the filter so the band stops saturating.
    // Narrowing bumps the revision, which clears the stall marker along with the cursor it described.
    const narrowed = store.update(definition.id, definition.revision, {
      ...definition,
      filters: { ...definition.filters, allLabels: ['grooming'] },
    }) as GithubAutomationDefinition;
    expect(store.state(definition.id)?.pinnedCursor).toBeUndefined();
    // The edit clears the marker that described the OLD definition, and the stall with it (#29).
    expect(store.state(definition.id)?.stalledAt).toBeUndefined();

    const beyond = { timestamp: '2026-09-11T09:31:09.000Z', tieBreaker: 'beyond' };
    const poller = fakePoller([...band(40), beyond]);
    const narrowedScheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: { owner: 'acme', repo: 'demo', poller: poller as never },
      launch: async () => ({ runId: 'unused' }),
    });

    await narrowedScheduler.check(narrowed);

    expect(poller.poll.mock.calls.map((call) => (call[3] as { maxRecords?: number }).maxRecords))
      .toEqual([undefined]);
    expect(store.state(definition.id)?.cursor).toEqual(beyond);
    expect(store.state(definition.id)?.pinnedCursor).toBeUndefined();
    expect(store.state(definition.id)?.stalledAt).toBeUndefined();
  });

  it('leaves an ordinary no-new-events poll alone — one call, no marker', async () => {
    const { store, definition } = await setup();
    store.setState(definition.id, (current) => ({
      ...current,
      cursor: { timestamp: '2026-07-26T01:00:00.000Z', tieBreaker: 'current' },
    }));
    const poll = vi.fn(async () => ({ candidates: [], truncated: false, pages: 1, cursor: undefined }));
    const scheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: { owner: 'acme', repo: 'demo', poller: { poll } as never },
      launch: async () => ({ runId: 'unused' }),
    });

    await scheduler.check(definition);

    expect(poll).toHaveBeenCalledTimes(1);
    expect(poll).toHaveBeenCalledWith('acme', 'demo', definition, { since: '2026-07-26T00:58:00.000Z', through: { timestamp: '2026-07-26T01:00:00.000Z', tieBreaker: 'current' }, maxPages: MAX_SATURATED_SEARCH_PAGES });
    expect(store.state(definition.id)?.pinnedCursor).toBeUndefined();
    expect(store.state(definition.id)?.stalledAt).toBeUndefined();
    expect(store.state(definition.id)?.cursor).toEqual({ timestamp: '2026-07-26T01:00:00.000Z', tieBreaker: 'current' });
    expect(store.logs({ automationId: definition.id })[0]?.reason).toBe('Scheduled check completed.');
  });

  it('does not climb in preview mode — the cursor it would climb for is never stored', async () => {
    const { store, definition, poller } = await pinnedAt(band(150));
    const scheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: { owner: 'acme', repo: 'demo', poller: poller as never },
      launch: async () => ({ runId: 'unused' }),
    });

    await scheduler.check(definition, 'preview');

    expect(poller.poll).toHaveBeenCalledTimes(1);
    expect(store.state(definition.id)?.pinnedCursor).toBeUndefined();
  });
});

/**
 * #29: the reporter's burst is 74 `ready-for-agent` label events plus the matching issue-opened
 * events inside three minutes — over 100 records in one 120-second overlap band, on a filter that
 * is ALREADY narrow, so #982's "narrow the filter" advice cannot save it. At the search API's own
 * ceiling the widening ladder has nowhere left to climb, and refusing to move froze the cursor for
 * 8+ hours: issues labelled afterwards were never seen.
 */
describe('ProjectAutomationScheduler — a burst over the record ceiling (#29)', () => {
  /** The observed shape: a real `GithubPoller` over `gh api` responses, so this exercises the
   *  poller's own paging and cursor derivation, not a stub of it. */
  function burstRun(events: Array<{ timestamp: string; tieBreaker: string; number: number }>) {
    return vi.fn(async (_executable: string, args: readonly string[]) => {
      const query = args.find((arg) => arg.startsWith('q=')) ?? '';
      const perPage = Number(args.find((arg) => arg.startsWith('per_page='))?.slice('per_page='.length));
      const page = Number(args.find((arg) => arg.startsWith('page='))?.slice('page='.length) ?? '1');
      const since = query.match(/(?:created|updated):>=(\S+)/)?.[1];
      const inWindow = events.filter((event) => !since || event.timestamp >= since);
      return JSON.stringify({ items: inWindow.slice((page - 1) * perPage, page * perPage).map((event) => issue(event.number, event.timestamp)) });
    });
  }

  const issue = (number: number, createdAt: string) => ({
    id: number, node_id: `I_${number}`, number, title: `Issue ${number}`,
    html_url: `https://github.com/acme/demo/issues/${number}`, created_at: createdAt, updated_at: createdAt,
    user: { login: 'alice' }, assignees: [], labels: [{ name: 'ready-for-agent' }],
    repository_url: 'https://api.github.com/repos/acme/demo',
  });

  /** 150 issue events inside one 120-second band — the reporter's 22:46–22:49Z burst. */
  const burst = (count: number, startMs = Date.parse('2026-12-08T22:46:00.000Z')) =>
    Array.from({ length: count }, (_, index) => ({
      number: index + 1,
      tieBreaker: `I_${index + 1}`,
      timestamp: new Date(startMs + index * 500).toISOString(),
    }));

  it('passes the burst, launches the fresh event after it once, and never relaunches the burst', async () => {
    const { store, definition } = await setup();
    const events = burst(150);
    const fresh = { number: 900, tieBreaker: 'I_900', timestamp: '2026-12-08T23:30:00.000Z' };
    // Parked at the burst's last record, as the reporter's cursor was at 22:48:35Z.
    store.setState(definition.id, (current) => ({ ...current, cursor: { timestamp: events.at(-1)!.timestamp, tieBreaker: events.at(-1)!.tieBreaker } }));
    const run = burstRun([...events, fresh]);
    const launched: string[] = [];
    const scheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: { owner: 'acme', repo: 'demo', poller: new GithubPoller({ run }) },
      launch: async (_definition, candidate) => {
        launched.push(candidate.eventId);
        return { runId: `run-${launched.length}` };
      },
    });

    await scheduler.check(definition);

    // RED without the fix: the cursor stays at the burst's last record and the fresh event is never seen.
    expect(store.state(definition.id)?.cursor).toEqual({ timestamp: fresh.timestamp, tieBreaker: fresh.tieBreaker });
    expect(launched).toEqual([`acme/demo:I_900:issue.opened:${fresh.timestamp}`]);

    // The burst is already past the cursor, so the next poll must not relaunch any of it.
    launched.length = 0;
    await scheduler.check(definition);
    expect(launched).toEqual([]);
  });

  it('advances monotonically across consecutive polls when the burst is bigger than the page budget', async () => {
    const { store, definition } = await setup();
    const events = burst(400);
    const fresh = { number: 900, tieBreaker: 'I_900', timestamp: '2026-12-09T01:00:00.000Z' };
    store.setState(definition.id, (current) => ({ ...current, cursor: { timestamp: events[0]!.timestamp, tieBreaker: events[0]!.tieBreaker } }));
    const run = burstRun([...events, fresh]);
    const scheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: { owner: 'acme', repo: 'demo', poller: new GithubPoller({ run }) },
      launch: async () => ({ runId: 'unused' }),
    });

    const seen: string[] = [];
    for (let poll = 0; poll < 8; poll += 1) {
      await scheduler.check(definition);
      const cursor = store.state(definition.id)?.cursor;
      expect(cursor).toBeDefined();
      seen.push(cursor!.timestamp);
    }

    // Strictly non-decreasing, and no poll leaves the cursor where the previous one left it until the
    // burst is behind it: the freeze this ticket reports was a cursor that stopped moving entirely.
    const order = [...seen].sort();
    expect(seen).toEqual(order);
    expect(new Set(seen).size).toBeGreaterThan(1);
    // Bounded page budget, not an infinite drain: 400 records cannot pass in one interval.
    expect(seen.some((timestamp, poll) => poll > 0 && timestamp !== seen[poll - 1])).toBe(true);
    // It does get there — the fresh event is eventually seen rather than missed forever.
    expect(seen.at(-1)).toBe(fresh.timestamp);
  });

  /**
   * The genuinely-impossible case: more than the search API's own ceiling of records sit AFTER the
   * cursor, inside one overlap band. Paging cannot help — every page is full — so the cursor moves as
   * far as the budget allows and the rest is named rather than dropped silently (#29).
   */
  it('names the automation and the stuck timestamp when progress is genuinely impossible', async () => {
    const { store, definition } = await setup();
    // 150 records after the cursor: the ceiling carries 100, so 50 must stay unread.
    const events = burst(150);
    store.setState(definition.id, (current) => ({ ...current, cursor: { timestamp: events[0]!.timestamp, tieBreaker: events[0]!.tieBreaker } }));
    const scheduler = new ProjectAutomationScheduler({
      projectId: 'p',
      timeZone: 'UTC',
      store,
      github: { owner: 'acme', repo: 'demo', poller: new GithubPoller({ run: burstRun(events) }) },
      launch: async () => ({ runId: 'unused' }),
    });

    await scheduler.check(definition);

    // The cursor advanced as far as the ceiling allows — 100 records past where it started — and
    // never stayed put.
    expect(store.state(definition.id)?.cursor).toEqual({ timestamp: events[100]!.timestamp, tieBreaker: events[100]!.tieBreaker });
    expect(store.state(definition.id)?.stalledAt).toBeDefined();
    const stalled = store.logs({ automationId: definition.id, result: 'error' });
    expect(stalled[0]).toMatchObject({
      result: 'error',
      reason: expect.stringContaining(`Automation ${definition.id} is stuck at`),
    });
    // The automation's name, the instant it is stuck at, and how many records remain unread.
    expect(stalled[0]?.reason).toContain(store.state(definition.id)?.cursor?.timestamp ?? '');
    expect(stalled[0]?.reason).toContain('49 records');
  });
});

describe('WorkspaceAutomationScheduler', () => {
  it('arms its first timer when a definition is enabled after startup', async () => {
    const { store, definition } = await setup();
    store.update(definition.id, definition.revision, { ...definition, enabled: false });
    const coordinator = {
      refresh: vi.fn(async () => undefined),
      enabledProjectIds: () => store.list().some((item) => item.enabled) ? ['p'] : [],
      store: () => store,
    };
    const scheduler = new WorkspaceAutomationScheduler({
      coordinator: coordinator as never,
      handle: () => ({ projectId: 'p', timeZone: 'UTC', store, github: { owner: 'acme', repo: 'demo', poller: { poll: async () => ({ candidates: [], truncated: false, pages: 1 }) } as never } }),
    });
    await scheduler.start();
    expect(scheduler.hasTimer()).toBe(false);
    const paused = store.get(definition.id)!;
    store.update(paused.id, paused.revision, { ...paused, enabled: true });
    await scheduler.reschedule();
    expect(scheduler.hasTimer()).toBe(true);
    scheduler.stop();
  });

  it('keeps one timer when overlapping reschedules resolve out of order', async () => {
    vi.useFakeTimers();
    try {
      const { store } = await setup();
      const releases: Array<() => void> = [];
      const coordinator = {
        refresh: () => new Promise<void>((resolve) => releases.push(resolve)),
        enabledProjectIds: () => ['p'],
        store: () => store,
      };
      const scheduler = new WorkspaceAutomationScheduler({
        coordinator: coordinator as never,
        handle: () => ({ projectId: 'p', timeZone: 'UTC', store, github: { owner: 'acme', repo: 'demo', poller: { poll: async () => ({ candidates: [], truncated: false, pages: 1 }) } as never } }),
      });
      const started = scheduler.start();
      releases.shift()!();
      await started;
      const first = scheduler.reschedule();
      const second = scheduler.reschedule();
      releases.pop()!();
      await second;
      releases.shift()!();
      await first;
      expect(vi.getTimerCount()).toBe(1);
      scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets an in-flight check of an edited automation finish without re-arming its old revision (#1736)', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse('2026-10-28T12:00:00Z'));
      const { store, definition } = await setup();
      store.setState(definition.id, (state) => ({ ...state, nextCheckAt: new Date().toISOString() }));
      const polls: Array<{ revision: number; labels: string[] | undefined }> = [];
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      let first = true;
      const poll = vi.fn(async (_owner: string, _repo: string, polled: GithubAutomationDefinition) => {
        polls.push({ revision: polled.revision, labels: polled.filters.anyLabels });
        if (first) { first = false; await blocked; }
        return { candidates: [], truncated: false, pages: 1 };
      });
      const scheduler = new WorkspaceAutomationScheduler({
        coordinator: { refresh: async () => undefined, enabledProjectIds: () => ['p'], store: () => store } as never,
        handle: () => ({ projectId: 'p', timeZone: 'UTC', store, github: { owner: 'acme', repo: 'demo', poller: { poll } as never }, launch: async () => ({ runId: 'unused' }) }),
      });
      const edit = async (labels: string[]) => {
        const latest = store.get(definition.id) as GithubAutomationDefinition;
        store.update(latest.id, latest.revision, { ...latest, filters: { ...latest.filters, anyLabels: labels } });
        await scheduler.reschedule();
      };
      await scheduler.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(polls).toHaveLength(1);
      await edit(['v2']);
      release();
      await vi.advanceTimersByTimeAsync(1);
      // Before the fix the settled rev-1 check re-armed a second chain that reschedule() could not reach.
      expect(vi.getTimerCount()).toBe(1);
      await edit(['v3']);
      polls.length = 0;
      await vi.advanceTimersByTimeAsync(3 * 300_000);
      expect(polls.length).toBeGreaterThan(0);
      expect(polls.every((item) => item.labels?.[0] === 'v3')).toBe(true);
      expect(vi.getTimerCount()).toBe(1);
      scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('WorkspaceAutomationScheduler — a shortened interval is not held back by the old retry floor (#1736)', () => {
  it('retries an edited poll after its new interval, not the one it failed under', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse('2026-10-28T12:00:00Z'));
      const { store, definition } = await setup();
      store.update(definition.id, definition.revision, { ...definition, intervalSeconds: 3600 });
      store.setState(definition.id, (state) => ({ ...state, nextCheckAt: new Date().toISOString() }));
      const poll = vi.fn(async () => ({ candidates: [], truncated: false, pages: 1 }));
      const scheduler = new WorkspaceAutomationScheduler({
        coordinator: { refresh: async () => undefined, enabledProjectIds: () => ['p'], store: () => store } as never,
        handle: () => ({ projectId: 'p', timeZone: 'UTC', store, github: { owner: 'acme', repo: 'demo', poller: { poll } as never }, launch: async () => ({ runId: 'unused' }) }),
      });
      // Another process holds the polling lease: the check is skipped and floored one old interval out.
      const lease = store.acquireLease()!;
      await scheduler.start();
      await vi.advanceTimersByTimeAsync(1);
      lease.release();
      expect(poll).not.toHaveBeenCalled();
      const latest = store.get(definition.id) as GithubAutomationDefinition;
      store.update(latest.id, latest.revision, { ...latest, intervalSeconds: 60 });
      store.setState(latest.id, (state) => ({ ...state, nextCheckAt: new Date(Date.now() + 60_000).toISOString() }));
      await scheduler.reschedule();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(poll).toHaveBeenCalledTimes(1);
      scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('WorkspaceAutomationScheduler — both kinds (spec 2026-09-14)', () => {
  const T0 = Date.parse('2026-09-14T03:59:00Z');

  async function workspace(withGithub: boolean) {
    const dir = await mkdtemp(join(tmpdir(), 'cezar-scheduler-kinds-')); dirs.push(dir);
    const store = AutomationStore.open(dir);
    store.create({ name: 'Nightly', enabled: true, kind: 'schedule', schedule: { type: 'daily', hour: 4, minute: 0 }, task: { prompt: 'Bump' } }, 'nightly');
    store.create({ name: 'Issues', enabled: true, events: ['issue.opened'], intervalSeconds: 300, filters: { lookbackDays: 7, maxRecords: 25 }, task: { prompt: 'Review' } }, 'issues');
    store.setState('issues', (current) => ({ ...current, nextCheckAt: new Date(T0 + 30 * 60_000).toISOString() }));
    const launchSchedule = vi.fn(async () => ({ runId: 'sched-run' }));
    const poll = vi.fn(async () => ({ candidates: [], truncated: false, pages: 1 }));
    let now = T0;
    const scheduler = new WorkspaceAutomationScheduler({
      coordinator: { refresh: async () => undefined, enabledProjectIds: () => ['p'], store: () => store } as never,
      handle: () => ({
        projectId: 'p', timeZone: 'UTC', store, launchSchedule,
        ...(withGithub ? { github: { owner: 'acme', repo: 'demo', poller: { poll } as never } } : {}),
      }),
      now: () => now,
    });
    return { store, scheduler, launchSchedule, poll, tick: (ms: number) => { now = ms; } };
  }

  it('arms one timer for the earlier of a poll and a schedule, and fires the schedule', async () => {
    vi.useFakeTimers();
    try {
      const { store, scheduler, launchSchedule, poll } = await workspace(true);
      vi.setSystemTime(T0);
      await scheduler.start();
      expect(scheduler.hasTimer()).toBe(true);
      // The schedule persisted its next occurrence (04:00) on first sight; the poll is due at 04:29.
      expect(store.state('nightly')?.nextRunAt).toBe('2026-09-14T04:00:00.000Z');
      await vi.advanceTimersByTimeAsync(61_000);
      expect(launchSchedule).toHaveBeenCalledTimes(1);
      expect(poll).not.toHaveBeenCalled();
      expect(store.latestReceipts().get('nightly:schedule:2026-09-14T04:00:00.000Z')).toMatchObject({ status: 'launched', runId: 'sched-run' });
      // Re-armed for tomorrow, not for right now.
      expect(store.state('nightly')?.nextRunAt).toBe('2026-09-15T04:00:00.000Z');
      expect(scheduler.hasTimer()).toBe(true);
      scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips the poll kind for a project without a GitHub remote but still fires its schedule', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, launchSchedule, poll } = await workspace(false);
      vi.setSystemTime(T0);
      await scheduler.start();
      expect(scheduler.hasTimer()).toBe(true);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(launchSchedule).toHaveBeenCalledTimes(1);
      expect(poll).not.toHaveBeenCalled();
      scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('WorkspaceAutomationScheduler — a rejected check never re-arms at zero delay (#983)', () => {
  const T0 = Date.parse('2026-09-14T06:00:00Z');

  /**
   * `persist: false` models a cockpit that cannot write its automation state — a read-only home
   * degrades rather than crashing (AGENTS.md). Nothing then moves `nextCheckAt` forward, so the
   * workspace scheduler's own retry floor is the only thing standing between a rejected check and
   * a `Math.max(0, past - now) === 0` spin.
   */
  async function project(id: string, dueAt: number, options: { persist?: boolean } = {}) {
    const dir = await mkdtemp(join(tmpdir(), `cezar-scheduler-retry-${id}-`)); dirs.push(dir);
    const store = AutomationStore.open(dir);
    const definition = store.create({ name: 'Issues', enabled: true, events: ['issue.opened'], intervalSeconds: 300, filters: { lookbackDays: 7, maxRecords: 25 }, task: { prompt: 'Review' } }, `${id}-issues`) as GithubAutomationDefinition;
    store.setState(definition.id, (current) => ({ ...current, nextCheckAt: new Date(dueAt).toISOString() }));
    if (options.persist === false) store.setState = () => { throw new Error('read-only automation state'); };
    return { store, definition };
  }

  it('pushes a rejected check out by its interval instead of spinning, then tries it again', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const poll = vi.fn(async () => { throw new Error('rate limited'); });
      const { store } = await project('a', T0 - 60_000, { persist: false });
      const scheduler = new WorkspaceAutomationScheduler({
        coordinator: { refresh: async () => undefined, enabledProjectIds: () => ['a'], store: () => store } as never,
        handle: () => ({ projectId: 'a', timeZone: 'UTC', store, github: { owner: 'acme', repo: 'demo', poller: { poll } as never }, launch: async () => ({ runId: 'unused' }) }),
        now: () => T0,
      });
      await scheduler.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(poll).toHaveBeenCalledTimes(1);
      // Before the fix this re-armed at 0ms and burned CPU until the lock aged out.
      await vi.advanceTimersByTimeAsync(299_000);
      expect(poll).toHaveBeenCalledTimes(1);
      // A backoff, not a mute: once the interval has passed the check runs again.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(poll).toHaveBeenCalledTimes(2);
      scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives the workspace slot to another project while the failing one waits out its floor', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      const failing = vi.fn(async () => { throw new Error('rate limited'); });
      const healthy = vi.fn(async () => ({ candidates: [], truncated: false, pages: 1 }));
      const stores: Record<string, AutomationStore> = {
        a: (await project('a', T0 - 60_000, { persist: false })).store,
        b: (await project('b', T0 + 30_000)).store,
      };
      const scheduler = new WorkspaceAutomationScheduler({
        coordinator: { refresh: async () => undefined, enabledProjectIds: () => ['a', 'b'], store: (id: string) => stores[id] } as never,
        handle: (projectId, store) => ({ projectId, timeZone: 'UTC', store, github: { owner: 'acme', repo: 'demo', poller: { poll: projectId === 'a' ? failing : healthy } as never }, launch: async () => ({ runId: 'unused' }) }),
        now: () => T0,
      });
      await scheduler.start();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(failing).toHaveBeenCalledTimes(1);
      // Before the fix project 'a' owned the workspace's only slot and 'b' never got a turn.
      expect(healthy).toHaveBeenCalledTimes(1);
      scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

it('backs off a contended composer start so another project can launch, without consuming it', async () => {
  vi.useFakeTimers();
  const now = Date.parse('2026-10-13T09:00:00Z');
  vi.setSystemTime(now);
  const first = await setup(), second = await setup();
  first.store.delete(first.definition.id); second.store.delete(second.definition.id);
  const make = (store: AutomationStore, offset: number) => store.create({ name: 'Deferred', kind: 'schedule', enabled: true,
    schedule: { type: 'once', date: '2026-10-13', hour: 8, minute: 0 }, task: { prompt: 'test' },
    deferredStart: { origin: 'composer', reason: 'at', notBefore: new Date(now - 2000 + offset).toISOString(), timeZone: 'UTC',
      binding: { runner: 'claude', revision: 'r', accounts: [] }, creationKey: 'key', requestDigest: 'digest', status: 'pending', runIds: [] } });
  const a = make(first.store, 0), b = make(second.store, 1);
  const lease = first.store.acquireLease()!;
  const attempts = vi.spyOn(first.store, 'acquireLease');
  const launch = vi.fn(async () => ({ runId: 'run' }));
  const scheduler = new WorkspaceAutomationScheduler({ coordinator: { refresh: async () => {}, enabledProjectIds: () => ['a', 'b'], store: (id: string) => id === 'a' ? first.store : second.store } as unknown as import('./coordinator.ts').AutomationCoordinator,
    handle: (projectId, store) => ({ projectId, store, timeZone: 'UTC', validateDeferred: async () => {}, launchSchedule: launch }) });
  try {
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(200);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(second.store.get(b.id)).toBeUndefined();
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(first.store.get(a.id)?.deferredStart?.notBefore).toBe(a.deferredStart?.notBefore);
    lease.release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(launch).toHaveBeenCalledTimes(2);
  } finally { scheduler.stop(); lease.release(); vi.useRealTimers(); }
});

it('retains a recurring occurrence on contention and retries without starving another project', async () => {
  vi.useFakeTimers();
  const now = Date.parse('2026-10-13T09:00:00Z');
  vi.setSystemTime(now);
  const first = await setup(), second = await setup();
  first.store.delete(first.definition.id); second.store.delete(second.definition.id);
  const make = (store: AutomationStore, offset: number) => {
    const definition = store.create({ name: 'Daily', kind: 'schedule', enabled: true,
      schedule: { type: 'daily', hour: 9, minute: 0 }, task: { prompt: 'test' } });
    store.setState(definition.id, s => ({ ...s, nextRunAt: new Date(now - 2000 + offset).toISOString() }));
    return definition;
  };
  const a = make(first.store, 0); make(second.store, 1);
  const lease = first.store.acquireLease()!;
  const attempts = vi.spyOn(first.store, 'acquireLease');
  const launch = vi.fn(async () => ({ runId: 'run' }));
  const scheduler = new WorkspaceAutomationScheduler({
    coordinator: { refresh: async () => {}, enabledProjectIds: () => ['a', 'b'], store: (id: string) => id === 'a' ? first.store : second.store } as unknown as import('./coordinator.ts').AutomationCoordinator,
    handle: (projectId, store) => ({ projectId, store, timeZone: 'UTC', launchSchedule: launch }),
  });
  try {
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(200);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(first.store.state(a.id)?.nextRunAt).toBe(new Date(now - 2000).toISOString());
    lease.release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(Date.parse(first.store.state(a.id)!.nextRunAt!)).toBeGreaterThan(now);
  } finally { scheduler.stop(); lease.release(); vi.useRealTimers(); }
});

describe('WorkspaceAutomationScheduler — long waits (#1340)', () => {
  const MAX_WAIT = 2_147_483_647;
  const T0 = Date.parse('2026-10-14T12:00:00Z');

  async function futureSchedule(days: number, deferred = true) {
    const { store, definition } = await setup();
    store.delete(definition.id);
    const due = T0 + days * 86_400_000;
    const at = new Date(due).toISOString();
    const scheduled = store.create({
      name: 'Future task', kind: 'schedule', enabled: true,
      schedule: { type: 'once', date: at.slice(0, 10), hour: 12, minute: 0 },
      task: { prompt: 'test' },
      ...(deferred ? { deferredStart: {
        origin: 'composer' as const, reason: 'at' as const, notBefore: at, timeZone: 'UTC',
        binding: { runner: 'claude' as const, revision: 'r', accounts: [] },
        creationKey: 'key', requestDigest: 'digest', status: 'pending' as const, runIds: [],
      } } : {}),
    });
    const launch = vi.fn(async () => ({ runId: 'future-run' }));
    const scheduler = new WorkspaceAutomationScheduler({
      coordinator: { refresh: async () => {}, enabledProjectIds: () => ['p'], store: () => store } as never,
      handle: () => ({ projectId: 'p', store, timeZone: 'UTC', validateDeferred: async () => {}, launchSchedule: launch }),
    });
    return { store, scheduled, due, launch, scheduler };
  }

  it.each([
    { days: 30, deferred: true },
    { days: 60, deferred: true },
    { days: 30, deferred: false },
  ])('bounds a $days-day wait (deferred=$deferred) and launches exactly once at the due instant', async ({ days, deferred }) => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { scheduler, launch, store, due } = await futureSchedule(days, deferred);
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const lease = vi.spyOn(store, 'acquireLease');
    try {
      await scheduler.start();
      // Fails immediately on the old implementation, before advancing an overflowing timer.
      expect(timer).toHaveBeenLastCalledWith(expect.any(Function), MAX_WAIT);
      for (let remaining = due - T0; remaining > MAX_WAIT; remaining -= MAX_WAIT) {
        await vi.advanceTimersByTimeAsync(MAX_WAIT);
        expect(launch).not.toHaveBeenCalled();
        expect(lease).not.toHaveBeenCalled();
        expect(store.receipts()).toEqual([]);
        expect(vi.getTimerCount()).toBe(1);
        expect(timer).toHaveBeenLastCalledWith(expect.any(Function), Math.min(MAX_WAIT, remaining - MAX_WAIT));
      }
      await vi.advanceTimersByTimeAsync(due - Date.now() - 1);
      expect(launch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(launch).toHaveBeenCalledTimes(1);
      expect(store.receipts().filter(receipt => receipt.status === 'launched')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(86_400_000);
      expect(launch).toHaveBeenCalledTimes(1);
      expect(scheduler.hasTimer()).toBe(false);
    } finally {
      scheduler.stop();
      timer.mockRestore();
      vi.useRealTimers();
    }
  });

  it('cancels intermediate waits on stop and replaces them on reschedule', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { scheduler, store, scheduled, launch } = await futureSchedule(60);
    try {
      await scheduler.start();
      await vi.advanceTimersByTimeAsync(MAX_WAIT);
      scheduler.stop();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(MAX_WAIT);
      expect(launch).not.toHaveBeenCalled();
      await scheduler.start();
      expect(vi.getTimerCount()).toBe(1);
      // A newly due item must replace the long wait, with no stale timer left behind.
      store.delete(scheduled.id);
      store.create({
        name: 'Soon', kind: 'schedule', enabled: true,
        schedule: { type: 'once', date: '2026-12-01', hour: 12, minute: 0 },
        task: { prompt: 'test' },
      }, 'soon');
      store.setState('soon', state => ({ ...state, nextRunAt: new Date(Date.now() + 60_000).toISOString() }));
      await scheduler.reschedule();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(launch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(launch).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      scheduler.stop();
      vi.useRealTimers();
    }
  });
});

describe('WorkspaceAutomationScheduler — a project the handle map never heard of (#2041)', () => {
  async function unseen() {
    const dir = await mkdtemp(join(tmpdir(), 'cezar-scheduler-unseen-')); dirs.push(dir);
    const store = AutomationStore.open(dir);
    store.create({ name: 'Nightly', enabled: true, kind: 'schedule', schedule: { type: 'daily', hour: 4, minute: 0 }, task: { prompt: 'Bump' } }, 'nightly');
    // The server's map, filled only at boot and on the in-process `project-added` event.
    const handles = new Map<string, ProjectAutomationHandle>();
    const coordinator = { refresh: async () => undefined, enabledProjectIds: () => ['b'], store: () => store } as never;
    return { store, handles, coordinator };
  }

  it('resolves the missing handle on reschedule and arms the project', async () => {
    const { store, handles, coordinator } = await unseen();
    const warn = vi.fn();
    const scheduler = new WorkspaceAutomationScheduler({
      coordinator, warn,
      handle: (projectId) => handles.get(projectId),
      resolveHandle: async (projectId) => { handles.set(projectId, { projectId, store, timeZone: 'UTC' }); },
    });
    await scheduler.start();
    expect(scheduler.hasTimer()).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it('logs once, instead of skipping silently, when no handle can be built', async () => {
    const { coordinator } = await unseen();
    const warn = vi.fn();
    const scheduler = new WorkspaceAutomationScheduler({
      coordinator, warn,
      handle: () => undefined,
      resolveHandle: async () => { throw new Error('git exploded'); },
    });
    await scheduler.start();
    await scheduler.reschedule();
    expect(scheduler.hasTimer()).toBe(false);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining('git exploded'),
      expect.stringContaining('cannot be scheduled'),
      expect.stringContaining('git exploded'),
    ]);
    scheduler.stop();
  });
});

describe('WorkspaceAutomationScheduler — a GitHub capability registration could not resolve (#39)', () => {
  const T0 = Date.parse('2026-12-16T12:00:00Z');

  /** The incident's shape: a GitHub poll whose handle lost its `github` item, beside a schedule
   *  item that keeps firing while the poll silently disarms. */
  async function workspace(options: { pending: boolean; repairOnProbe?: number }) {
    const { store, definition } = await setup();
    store.setState(definition.id, (current) => ({ ...current, nextCheckAt: new Date(T0 - 60_000).toISOString() }));
    store.create({ name: 'Nightly', enabled: true, kind: 'schedule', schedule: { type: 'daily', hour: 4, minute: 0 }, task: { prompt: 'Bump' } }, 'nightly');
    const poll = vi.fn(async () => ({ candidates: [], truncated: false, pages: 1 }));
    const launchSchedule = vi.fn(async () => ({ runId: 'nightly-run' }));
    const repaired = (): ProjectAutomationHandle => ({
      projectId: 'p', store, timeZone: 'UTC', launchSchedule,
      github: { owner: 'acme', repo: 'demo', poller: { poll } as never },
    });
    const pending = (): ProjectAutomationHandle => ({
      projectId: 'p', store, timeZone: 'UTC', launchSchedule, githubPending: true,
    });
    const handles = new Map<string, ProjectAutomationHandle>([['p', options.pending ? pending() : repaired()]]);
    let probes = 0;
    const resolveHandle = vi.fn(async () => {
      probes += 1;
      if (options.repairOnProbe !== undefined && probes >= options.repairOnProbe) handles.set('p', repaired());
    });
    const scheduler = new WorkspaceAutomationScheduler({
      coordinator: { refresh: async () => undefined, enabledProjectIds: () => ['p'], store: () => store } as never,
      handle: (projectId) => handles.get(projectId),
      resolveHandle,
    });
    return { store, definition, scheduler, poll, launchSchedule, resolveHandle, probes: () => probes };
  }

  it('re-probes a pending handle and arms the GitHub item it disarmed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { scheduler, poll, launchSchedule, resolveHandle, probes } = await workspace({ pending: true, repairOnProbe: 2 });
    try {
      await scheduler.start();
      // The first probe still fails: the poll stays skipped — but the workspace now re-checks
      // instead of waiting out the nightly schedule with the poll silently disarmed.
      expect(probes()).toBe(1);
      expect(poll).not.toHaveBeenCalled();
      // One extra ms: the repaired poll arms at zero delay from inside the recheck's own tick.
      await vi.advanceTimersByTimeAsync(61_000);
      expect(probes()).toBe(2);
      expect(poll).toHaveBeenCalledTimes(1);
      expect(launchSchedule).not.toHaveBeenCalled();
    } finally {
      scheduler.stop();
      vi.useRealTimers();
    }
  });

  it('warns once for a poll skipped on a pending probe, and keeps re-checking', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { store, scheduler, poll, resolveHandle } = await workspace({ pending: true });
    const warn = vi.fn();
    // Rebuild with a warn spy: the handle map above already ran one probe per arm.
    const observed = new WorkspaceAutomationScheduler({
      coordinator: { refresh: async () => undefined, enabledProjectIds: () => ['p'], store: () => store } as never,
      warn,
      handle: () => ({ projectId: 'p', store, timeZone: 'UTC', githubPending: true }),
      resolveHandle,
    });
    try {
      await observed.start();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain('will be retried');
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      // Three rechecks later: still skipped (the probe never succeeds), still one warning.
      expect(poll).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(observed.hasTimer()).toBe(true);
    } finally {
      scheduler.stop();
      observed.stop();
      vi.useRealTimers();
    }
  });

  it('warns once for a project with genuinely no GitHub remote, without re-checking', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { store, scheduler, resolveHandle } = await workspace({ pending: false });
    const warn = vi.fn();
    const observed = new WorkspaceAutomationScheduler({
      coordinator: { refresh: async () => undefined, enabledProjectIds: () => ['p'], store: () => store } as never,
      warn,
      // A durable verdict: no `github`, not pending — nothing to repair, nothing to re-probe.
      handle: () => ({ projectId: 'p', store, timeZone: 'UTC' }),
      resolveHandle,
    });
    try {
      await observed.start();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain('no GitHub remote');
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(warn).toHaveBeenCalledTimes(1);
      // The timer waits for the nightly schedule — no recheck churn while nothing is repairable.
      expect(resolveHandle).not.toHaveBeenCalled();
      expect(observed.hasTimer()).toBe(true);
    } finally {
      scheduler.stop();
      observed.stop();
      vi.useRealTimers();
    }
  });

  it('rechecks a pending poll even when nothing else is due', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { store, definition } = await setup();
    store.setState(definition.id, (current) => ({ ...current, nextCheckAt: new Date(T0 - 60_000).toISOString() }));
    const poll = vi.fn(async () => ({ candidates: [], truncated: false, pages: 1 }));
    const launchSchedule = vi.fn(async () => ({ runId: 'nightly-run' }));
    const repaired = (): ProjectAutomationHandle => ({
      projectId: 'p', store, timeZone: 'UTC', launchSchedule,
      github: { owner: 'acme', repo: 'demo', poller: { poll } as never },
    });
    // A GitHub-only project: the poll is the sole item, so no due queue rides along with the
    // recheck wake — the idle branch must arm it, or the pending poll waits on an unrelated edit.
    const handles = new Map<string, ProjectAutomationHandle>([['p', {
      projectId: 'p', store, timeZone: 'UTC', launchSchedule, githubPending: true,
    }]]);
    let probes = 0;
    const scheduler = new WorkspaceAutomationScheduler({
      coordinator: { refresh: async () => undefined, enabledProjectIds: () => ['p'], store: () => store } as never,
      handle: (projectId) => handles.get(projectId),
      resolveHandle: async () => {
        probes += 1;
        if (probes >= 2) handles.set('p', repaired());
      },
    });
    try {
      await scheduler.start();
      expect(probes).toBe(1);
      expect(poll).not.toHaveBeenCalled();
      // One extra ms: the repaired poll arms at zero delay from inside the recheck's own tick.
      await vi.advanceTimersByTimeAsync(61_000);
      expect(probes).toBe(2);
      expect(poll).toHaveBeenCalledTimes(1);
    } finally {
      scheduler.stop();
      vi.useRealTimers();
    }
  });
});
