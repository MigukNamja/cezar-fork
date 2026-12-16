import { appendDuplicateOnce, runEventPollCycle, launchEventCandidate } from './event-poll-cycle.ts';
import type { AutomationCoordinator } from './coordinator.ts';
import { MAX_SATURATED_SEARCH_PAGES, POLL_RECORD_CEILING } from './github-poller.ts';
import type { GithubCandidate, GithubPoller, GithubPollResult } from './github-poller.ts';
import { ScheduleRunner, type ScheduleLauncher } from './schedule-runner.ts';
import type { AutomationStore } from './store.ts';
import type { TrackerDriver } from '../server/tracker/types.ts';
import type { TrackerFailure } from '@open-mercato/cezar-contract';
import { TrackerPoller, type TrackerAutomationCandidate } from './tracker-poller.ts';
import { isGithubAutomation, isScheduleAutomation, isTrackerAutomation, type AutomationRuntimeState, type GithubAutomationDefinition, type TrackerAutomationDefinition } from './types.ts';

const CURSOR_OVERLAP_MS = 120_000;

export { LeaseHeldError } from './event-poll-cycle.ts';

export interface AutomationLaunchResult { runId: string }
export type AutomationLauncher = (
  definition: GithubAutomationDefinition,
  candidate: GithubCandidate,
  receiptId: string,
) => Promise<AutomationLaunchResult>;
export type TrackerAutomationLauncher = (
  definition: TrackerAutomationDefinition,
  candidate: TrackerAutomationCandidate,
  receiptId: string,
) => Promise<AutomationLaunchResult>;

/**
 * One project as the schedulers see it. `github` is present only for a project whose remote is
 * on github.com (spec 2026-09-14-automations-redesign): a project without it still gets a
 * handle, so its scheduled automations fire — only the poll kind is skipped. `tracker` mirrors
 * this for a project with no Jira/Linear connection configured (2026-09-19 discussion).
 */
export interface ProjectAutomationHandle {
  validateDeferred?: import('./schedule-runner.ts').ScheduleRunnerHandle['validateDeferred'];
  deferredHoldUntil?: import('./schedule-runner.ts').ScheduleRunnerHandle['deferredHoldUntil'];
  deferredRunIds?: import('./schedule-runner.ts').ScheduleRunnerHandle['deferredRunIds'];
  projectId: string;
  store: AutomationStore;
  /** The zone every schedule is evaluated in — the server's own. */
  timeZone: string;
  /** `onPullRequestClosed` hears every merged or closed PR a poll saw, so managers close its merge cards. */
  github?: {
    owner: string;
    repo: string;
    poller: GithubPoller;
    onPullRequestClosed?: (number: number, state: 'merged' | 'closed') => void;
    onPullRequestObserved?: (candidate: GithubCandidate) => void;
  };
  /** Set when handle registration could not read the project's remote: a failed probe is not
   *  evidence of a remote-less project, and the scheduler re-probes such a handle instead of
   *  skipping the GitHub kind for good (#39). */
  githubPending?: boolean;
  /** `getDriver` re-resolves the project's tracker connection on every poll (it can be added,
   *  removed or reconnected between ticks) rather than being captured once at handle build time. */
  tracker?: { getDriver: () => Promise<TrackerDriver | TrackerFailure>; poller: TrackerPoller };
  launch?: AutomationLauncher;
  launchSchedule?: ScheduleLauncher;
  launchTracker?: TrackerAutomationLauncher;
  onChange?: (automationId: string, revision: number) => void;
  now?: () => number;
}

/** One request chain process-wide. The promise tail also prevents a failed request from
 * poisoning later projects. */
class GithubRequestArbiter {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(operation: () => Promise<T>): Promise<T> {
    const current = this.tail.then(operation, operation);
    this.tail = current.catch(() => undefined);
    return current;
  }
}
const githubRequests = new GithubRequestArbiter();

export class ProjectAutomationScheduler {
  constructor(private readonly handle: ProjectAutomationHandle) {}

  async check(definition: GithubAutomationDefinition, mode: 'preview' | 'execute' = 'execute'): Promise<GithubPollResult> {
    const github = this.handle.github;
    if (!github) throw new Error('No GitHub remote is configured');
    const detectionOnly = mode === 'execute' && !this.handle.launch;
    if (detectionOnly) mode = 'preview';
    /** This call is the scheduler's own turn, not a by-hand preview from the API. */
    const scheduled = mode === 'execute' || detectionOnly;
    const { store } = this.handle;
    /**
     * A poll whose whole budget lands inside the 120-second overlap band hands back the cursor it
     * was given, and the next interval derives the identical window from that same cursor: the
     * automation is pinned, logs `no-match` forever, and never fires again (#982). Only the
     * scheduler holds the stored cursor, so only it can tell "this poll made no progress" from
     * "this poll found nothing new" — and `laterCursor` answers that by reference, returning its
     * `current` argument unchanged when the observation is not later.
     */
    let climbedTo: number | undefined;
    let exhausted = false;
    let stillPinned = false;
    let remaining: number | undefined;
    let polledState: AutomationRuntimeState = {};
    return runEventPollCycle({
      store, definition, mode, scheduled, onChange: this.handle.onChange,
      poll: async state => {
        polledState = state;
        const since = state.cursor?.timestamp ?? state.baselineAt;
        const overlapSince = since ? new Date(Date.parse(since) - CURSOR_OVERLAP_MS).toISOString() : undefined;
        const drain = (maxRecords?: number) => githubRequests.run(() => github.poller.poll(github.owner, github.repo, definition,
          { since: overlapSince, through: state.cursor, maxPages: MAX_SATURATED_SEARCH_PAGES, ...(maxRecords === undefined ? {} : { maxRecords }) }));
        /**
         * The band is saturated when this poll's budget was the binding constraint, whatever the
         * cursor did. Testing the CURSOR instead would stop the ladder dead: with the overlap no
         * longer re-read (#29) a small budget always moves the cursor a little, so the ladder would
         * climb never and a 150-record band would drain 25 records per interval.
         */
        const saturated = (observed: GithubPollResult): boolean => observed.truncated;
        let result = await drain();
        let budget = Math.min(definition.filters.maxRecords, POLL_RECORD_CEILING);
        /**
         * A band still saturated at the ceiling stays pinned, so the climb is paid ONCE per pinned
         * cursor: `pinnedCursor` records the cursor the ladder failed at, and the cursor moving off
         * it is the recovery path that clears it (#982).
         *
         * "Failed" now means the cursor did not move, not that the band stayed saturated. Paging
         * through the band (#29) means a saturated band still moves the cursor a little every poll,
         * so a marker that suppressed the climb on saturation alone would freeze the cursor at the
         * first saturated record — the exact bug this ticket is about.
         */
        stillPinned = sameCursor(state.pinnedCursor, state.cursor);
        if (mode === 'execute' && state.cursor && !stillPinned) {
          // Safe to widen: `poll()` evaluates a contiguous prefix and takes its cursor from the last
          // evaluated observation, so a bigger budget only reaches further into the same ordered run.
          while (saturated(result) && budget < POLL_RECORD_CEILING) {
            budget = Math.min(budget * 2, POLL_RECORD_CEILING);
            result = await drain(budget);
            climbedTo = budget;
          }
          exhausted = saturated(result);
        }
        /** How many records the budget could not carry; only ever set on a truncated poll (#29). */
        remaining = exhausted ? result.remaining : undefined;
        for (const candidate of result.candidates) {
          if (candidate.event.startsWith('pull_request.')) github.onPullRequestObserved?.(candidate);
          if (candidate.event === 'pull_request.merged') github.onPullRequestClosed?.(candidate.number, 'merged');
          else if (candidate.event === 'pull_request.closed') github.onPullRequestClosed?.(candidate.number, 'closed');
        }
        return result;
      },
      eligible: (candidate, state) => !state.cursor || Date.parse(candidate.timestamp) >= Date.parse(state.cursor.timestamp) - CURSOR_OVERLAP_MS,
      launch: (candidate: GithubCandidate) => this.launch(definition, candidate),
      persist: (result, current) => {
        const cursor = laterCursor(current.cursor, result.cursor);
        // `sameCursor` is the identity test the marker uses, so "did not move" means the same thing.
        const moved = !sameCursor(current.cursor, cursor);
        /**
         * A band the search API cannot carry in full is named in state so a doctor check can see it
         * without reading the log (#29). Saturation is the test, not "the cursor did not move": a
         * band bigger than the page budget leaves a backlog that has to drain over further
         * intervals, and that is exactly what an operator needs to be told about. Any poll that
         * clears the band stops setting it.
         */
        const stalled = exhausted;
        return {
          ...current, revision: definition.revision, cursor,
          frozenHighWatermark: result.truncated && cursor?.tieBreaker ? { timestamp: cursor.timestamp, tieBreaker: cursor.tieBreaker } : undefined,
          // The marker is retired by a cursor that moves, so a poll that made progress pays the climb
          // again even though the band is still saturated (#29).
          pinnedCursor: !exhausted || moved ? undefined : cursor,
          stalledAt: stalled ? new Date().toISOString() : undefined,
          lastSuccessAt: new Date().toISOString(),
          nextCheckAt: new Date(Date.now() + definition.intervalSeconds * 1000).toISOString(),
          consecutiveFailures: 0,
          backoffUntil: undefined,
        };
      },
      reason: result => pollReason({
        climbedTo,
        exhausted,
        remaining,
        // The marker only still describes this poll if the cursor did not move after all.
        stillPinned: stillPinned && laterCursor(polledState.cursor, result.cursor) === polledState.cursor,
        cursor: polledState.cursor,
      }),
    }).then(result => {
      if (detectionOnly && store.get(definition.id)?.revision === definition.revision) {
        store.setState(definition.id, current => ({
          ...current,
          nextCheckAt: new Date(Date.now() + definition.intervalSeconds * 1000).toISOString(),
        }));
      }
      // A saturated band is logged twice on purpose (#29): the cycle's own `no-match` row describes
      // the poll, this row is the alert, and it fires exactly when `persist` marks the automation
      // stalled. Preview never writes state, so it never alerts.
      if (mode === 'execute' && store.state(definition.id)?.stalledAt !== undefined) {
        store.appendLog({
          automationId: definition.id, revision: definition.revision,
          result: 'error', reason: stallReason(definition.id, { cursor: store.state(definition.id)?.cursor, remaining }),
        });
        this.handle.onChange?.(definition.id, definition.revision);
      }
      return result;
    });
  }

  private async launch(definition: GithubAutomationDefinition, candidate: GithubCandidate): Promise<void> {
    if (this.hasRecentReviewRequestReceipt(definition, candidate)) {
      appendDuplicateOnce(this.handle.store, { automationId: definition.id, revision: definition.revision, event: candidate.event, reason: 'Already handled: a review was already requested on this pull request.', githubNumber: candidate.number, githubTitle: candidate.title, githubUrl: candidate.url });
      return;
    }
    if (this.hasRecentIssueReceipt(definition, candidate)) {
      this.handle.store.appendLog({ automationId: definition.id, revision: definition.revision, event: candidate.event, result: 'duplicate', reason: 'A durable receipt already exists for this automation and issue event burst.', githubNumber: candidate.number, githubTitle: candidate.title, githubUrl: candidate.url });
      return;
    }
    await launchEventCandidate({ store: this.handle.store, definition,
      receipt: { eventId: candidate.eventId, candidate },
      log: { event: candidate.event, githubNumber: candidate.number, githubTitle: candidate.title, githubUrl: candidate.url },
      launch: receiptId => this.handle.launch!(definition, candidate, receiptId),
    });
  }

  private hasRecentReviewRequestReceipt(definition: GithubAutomationDefinition, candidate: GithubCandidate): boolean {
    if (!isReviewRequestEvent(candidate.event)) return false;
    // The poller collapses all visible reviewer rows per PR. If GitHub indexes the next row just
    // after a poll, the following poll sees a new raw event id; keep the per-PR burst contract here.
    return this.hasReceiptWithinBurst(definition, candidate, isReviewRequestEvent);
  }

  /**
   * An issue opened with the watched label fires TWO distinct events in one poll — `issue.opened`
   * and the timeline's `issue.labeled` — each with its own receipt, so an automation listening to
   * both launched one task per event for the same ticket. The receipt key is per event; this is
   * the per-ISSUE burst contract: one launch per issue per burst window, exactly as the review
   * request family already had. A relabel after the window is a new request and still launches.
   */
  private hasRecentIssueReceipt(definition: GithubAutomationDefinition, candidate: GithubCandidate): boolean {
    if (!isIssueEvent(candidate.event)) return false;
    return this.hasReceiptWithinBurst(definition, candidate, isIssueEvent);
  }

  private hasReceiptWithinBurst(
    definition: GithubAutomationDefinition,
    candidate: GithubCandidate,
    familyOf: (event: GithubCandidate['event']) => boolean,
  ): boolean {
    const candidateAt = Date.parse(candidate.timestamp);
    if (!Number.isFinite(candidateAt)) return false;
    const burstWindowMs = Math.max(definition.intervalSeconds * 1_000, CURSOR_OVERLAP_MS);
    for (const receipt of this.handle.store.latestReceipts().values()) {
      const previous = receipt.candidate;
      if (receipt.automationId !== definition.id || !previous || !familyOf(previous.event)) continue;
      // The very same event read again is the shared receipt's answer ('Already handled'), logged
      // once per event; the burst contract is for a DIFFERENT event on the same ticket.
      if (receipt.eventId === candidate.eventId) continue;
      if (previous.repo !== candidate.repo || previous.nodeId !== candidate.nodeId) continue;
      const previousAt = Date.parse(previous.timestamp);
      if (Number.isFinite(previousAt) && Math.abs(candidateAt - previousAt) <= burstWindowMs) return true;
    }
    return false;
  }
}

/** Tracker facade for the shared event cycle; provider adapters own history and checkpoints. */
export class ProjectTrackerAutomationScheduler {
  constructor(private readonly handle: ProjectAutomationHandle) {}

  async check(definition: TrackerAutomationDefinition, mode: 'preview' | 'execute' = 'execute') {
    const tracker = this.handle.tracker;
    if (!tracker || !definition.trackerTrigger) {
      throw new Error('Choose an event to finish configuring this automation');
    }
    if (!definition.trackerTrigger.access) {
      // Visible once in the log, never a silent stop; the checkpoint is kept so polling resumes after review.
      const reason = `Tracker access needs review: agents no longer receive tracker tokens. Open this automation, confirm its access and save; polling resumes from where it stopped, or from now when it last polled more than its ${definition.filters?.lookbackDays ?? 7}-day lookback ago.`;
      if (mode === 'execute' && this.handle.store.logs({ automationId: definition.id, limit: 1 })[0]?.reason !== reason) {
        this.handle.store.appendLog({ automationId: definition.id, revision: definition.revision, result: 'error', reason });
        this.handle.onChange?.(definition.id, definition.revision);
      }
      throw new Error(reason);
    }
    const association = definition.trackerTrigger.association;
    const isCurrent = async () => {
      const driver = await tracker.getDriver();
      return !('available' in driver) && JSON.stringify(driver.association) === JSON.stringify(association);
    };
    return runEventPollCycle({
      store: this.handle.store, definition,
      mode: this.handle.launchTracker ? mode : 'preview',
      scheduled: mode === 'execute',
      onChange: this.handle.onChange, isCurrent,
      prepareState: state => {
        if (state.baselineAt) return;
        // Missing runtime state cannot safely replay historical events. Persist the
        // replacement before polling so every checkpoint shares this same baseline.
        const baselineAt = new Date().toISOString();
        this.handle.store.setState(definition.id, current => ({
          ...current, revision: definition.revision, baselineAt,
          checkpoint: undefined, consecutiveFailures: 0, backoffUntil: undefined,
        }));
        this.handle.store.appendLog({
          automationId: definition.id, revision: definition.revision, result: 'baseline',
          reason: `Tracker runtime baseline was missing; continuity gap before ${baselineAt}. Historical backlog was skipped.`,
        });
      },
      poll: async state => {
        const driver = await tracker.getDriver();
        if ('available' in driver) throw new Error(driver.reason);
        if (JSON.stringify(driver.association) !== JSON.stringify(association)) {
          throw new Error('Tracker connection or scope changed; save this automation again');
        }
        const fallbackBaseline = Date.now()
          - (mode === 'preview' ? definition.filters.lookbackDays * 86_400_000 : 0);
        const result = await tracker.poller.poll(driver, definition, {
          baselineAt: state.baselineAt ?? new Date(fallbackBaseline).toISOString(),
          checkpoint: state.checkpoint,
        });
        for (const gap of result.gaps ?? []) {
          this.handle.store.appendLog({
            automationId: definition.id, revision: definition.revision,
            result: 'skipped', trackerKey: gap.key,
            reason: `Tracker history continuity gap: ${gap.reason}`,
          });
        }
        return result;
      },
      launch: (candidate: TrackerAutomationCandidate) => this.launch(definition, candidate),
      persist: (result, current) => ({
        ...current, revision: definition.revision, checkpoint: result.checkpoint,
        lastSuccessAt: new Date().toISOString(),
        nextCheckAt: new Date(Date.now() + definition.intervalSeconds * 1000).toISOString(),
        consecutiveFailures: 0,
        backoffUntil: undefined,
      }),
    });
  }

  private async launch(definition: TrackerAutomationDefinition, candidate: TrackerAutomationCandidate): Promise<void> {
    await launchEventCandidate({ store: this.handle.store, definition,
      receipt: { eventId: candidate.eventId, trackerCandidate: candidate },
      log: { event: candidate.event, trackerKey: candidate.key, trackerTitle: candidate.title, trackerUrl: candidate.url },
      launch: receiptId => this.handle.launchTracker!(definition, candidate, receiptId),
    });
  }
}

function isReviewRequestEvent(event: GithubCandidate['event']): boolean {
  return event === 'pull_request.review_requested' || event === 'pull_request.rereview_requested';
}

function isIssueEvent(event: GithubCandidate['event']): boolean {
  return event === 'issue.opened' || event === 'issue.labeled' || event === 'issue.unlabeled';
}

/**
 * What the `no-match` row says. A pinned cursor used to be invisible — the only trace anywhere was
 * `frozenHighWatermark` in `automation-state.json` (#982) — so the poll log now names it.
 */
function pollReason(poll: {
  climbedTo?: number;
  exhausted: boolean;
  remaining?: number;
  stillPinned: boolean;
  cursor?: { timestamp: string };
}): string {
  if (poll.exhausted || poll.stillPinned) {
    const backlog = poll.remaining === undefined
      ? ''
      : `${poll.remaining} record${poll.remaining === 1 ? '' : 's'} past it are still unread.`;
    return `The 120-second overlap band at ${poll.cursor?.timestamp} holds ${POLL_RECORD_CEILING} or more records, `
      + 'so this poll read as far as its page budget allows. ' + backlog;
  }
  if (poll.climbedTo !== undefined) {
    return `The overlap band was saturated; a ${poll.climbedTo}-record re-poll moved the cursor past it.`;
  }
  return 'Scheduled check completed.';
}

/**
 * The stall row (#29). A cursor that will not move is the one outcome a `no-match` row buries, so it
 * is raised at error level too — the automation's own name and the timestamp it is stuck at, since a
 * doctor check or a log reader has nowhere else to read either from.
 */
function stallReason(automationId: string, poll: { cursor?: { timestamp: string }; remaining?: number }): string {
  const backlog = poll.remaining === undefined
    ? ''
    : ` ${poll.remaining} record${poll.remaining === 1 ? '' : 's'} remain unread past it.`;
  return `Automation ${automationId} is stuck at ${poll.cursor?.timestamp ?? 'no cursor'}: `
    + `the overlap band holds ${POLL_RECORD_CEILING} or more records and the page budget is spent.${backlog}`;
}

/** Cursor identity — the marker only holds while the stored cursor is still the one it recorded. */
function sameCursor(
  a: { timestamp: string; tieBreaker?: string } | undefined,
  b: { timestamp: string; tieBreaker?: string } | undefined,
): boolean {
  if (!a || !b) return false;
  return a.timestamp === b.timestamp && (a.tieBreaker ?? '') === (b.tieBreaker ?? '');
}

function laterCursor(
  current: { timestamp: string; tieBreaker?: string } | undefined,
  observed: { timestamp: string; tieBreaker: string } | undefined,
): { timestamp: string; tieBreaker?: string } | undefined {
  if (!observed) return current;
  if (!current) return observed;
  const order = observed.timestamp.localeCompare(current.timestamp)
    || observed.tieBreaker.localeCompare(current.tieBreaker ?? '');
  return order > 0 ? observed : current;
}

/** The shortest a failed item is ever pushed out; a poll interval is at least this anyway. */
const MIN_RETRY_MS = 60_000;
/** How often a workspace re-reads its state and re-probes pending handles while a repairable
 *  skip (a pending or missing handle) coexists with due items, so no capability gap survives
 *  until an operator notices the silence (#39). */
const RECHECK_INTERVAL_MS = 60_000;
/** Larger delays overflow Node's timer and become a 1ms wait. */
const MAX_TIMER_WAIT_MS = 2_147_483_647;

export interface WorkspaceAutomationSchedulerOptions {
  coordinator: AutomationCoordinator;
  handle: (projectId: string, store: AutomationStore) => ProjectAutomationHandle | undefined;
  /** Builds the handle for a project the server never heard being added — e.g. registered by
   *  `cez projects add` from another process (#2041). `reschedule()` awaits it on a miss. */
  resolveHandle?: (projectId: string) => Promise<void>;
  warn?: (message: string) => void;
  now?: () => number;
}

/** One workspace timer, created only while at least one enabled definition exists. */
export class WorkspaceAutomationScheduler {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private scheduleGeneration = 0;
  /** `projectId:automationId` → the instant a just-failed item may be tried again. */
  private readonly retryAfter = new Map<string, number>();
  /** Projects already warned about as unschedulable, so each miss is logged once, not per arm. */
  private readonly unarmed = new Set<string>();
  /** `projectId:automationId` already warned about as skipped for a missing GitHub capability. */
  private readonly disarmed = new Set<string>();
  /** A handle resolution is in flight: the recheck must not pile probes onto a hung one. */
  private resolvingHandles = false;
  constructor(private readonly options: WorkspaceAutomationSchedulerOptions) {}

  async start(): Promise<void> {
    this.stopped = false;
    await this.reschedule();
  }

  async reschedule(): Promise<void> {
    if (this.stopped) return;
    const generation = ++this.scheduleGeneration;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.options.coordinator.refresh();
    if (this.stopped || generation !== this.scheduleGeneration) return;
    await this.resolveMissingHandles();
    if (this.stopped || generation !== this.scheduleGeneration) return;
    this.schedule();
  }

  private async resolveMissingHandles(): Promise<void> {
    const { coordinator, handle, resolveHandle } = this.options;
    if (!resolveHandle || this.resolvingHandles) return;
    this.resolvingHandles = true;
    try {
      await Promise.all(coordinator.enabledProjectIds().map(async (projectId) => {
        const store = coordinator.store(projectId);
        if (!store) return;
        const current = handle(projectId, store);
        // A handle present but missing a resolvable GitHub capability is re-probed too: keeping
        // it as-is is what silently disarmed a whole workspace's poll kind once (#39).
        if (current && !current.githubPending) return;
        try {
          await resolveHandle(projectId);
        } catch (error) {
          this.options.warn?.(`Automations for project ${projectId}: resolving its handle failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }));
    } finally {
      this.resolvingHandles = false;
    }
  }

  /** Re-arm from persisted state and re-probe handles whose capability registration could not
   *  resolve. Drives the recheck wake a repairable skip arms, so a transient probe failure
   *  cannot disarm the workspace for good (#39). */
  private recheck(): void {
    this.schedule();
    void this.resolveMissingHandles().finally(() => { if (!this.stopped) this.schedule(); });
  }

  stop(): void {
    this.stopped = true;
    this.scheduleGeneration += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  hasTimer(): boolean { return this.timer !== undefined; }

  /**
   * Arm ONE timer for the earliest due item across every project and both kinds: a poll is due
   * at its `nextCheckAt`, a schedule at its `nextRunAt` (computed and persisted on first sight by
   * `ScheduleRunner.dueAt`). A poll whose project has no GitHub remote is skipped — the handle
   * says so — and a schedule needs no remote at all. While a skipped poll is repairable (its
   * handle's capability is pending, or the handle itself is missing), the timer doubles as a
   * recheck wake so the gap closes without an operator noticing the silence (#39).
   */
  private schedule(): void {
    if (this.stopped) return;
    const now = this.options.now?.() ?? Date.now();
    const due: Array<{ key: string; at: number; retryAfterMs: number; fire: () => Promise<unknown> }> = [];
    const live = new Set<string>();
    let repairable = false;
    let pendingCapability = false;
    for (const projectId of this.options.coordinator.enabledProjectIds()) {
      const store = this.options.coordinator.store(projectId);
      if (!store) continue;
      const handle = this.options.handle(projectId, store);
      if (!handle) {
        // Never a silent skip (#2041): the cockpit still shows these automations as scheduled.
        if (!this.unarmed.has(projectId)) this.options.warn?.(`Automations for project ${projectId} are enabled but cannot be scheduled: no automation handle for the project.`);
        this.unarmed.add(projectId);
        repairable = true;
        continue;
      }
      this.unarmed.delete(projectId);
      for (const definition of store.list().filter((item) => item.enabled)) {
        const key = `${projectId}:${definition.id}`;
        live.add(key);
        if (isGithubAutomation(definition)) {
          if (!handle.github) {
            // Never a silent skip (#2041, extended by #39): a poll kind without a GitHub
            // capability is either a registration probe that failed — repairable, re-probed on
            // the next recheck — or a project that genuinely has no GitHub remote. Warn once
            // per automation, not per arm.
            if (!this.disarmed.has(key)) this.options.warn?.(`Automations for project ${projectId}: "${definition.name}" is enabled but its GitHub poll is skipped — ${handle.githubPending ? 'the remote probe did not resolve the project GitHub capability; it will be retried' : 'the project has no GitHub remote'}.`);
            this.disarmed.add(key);
            if (handle.githubPending) { repairable = true; pendingCapability = true; }
            continue;
          }
          this.disarmed.delete(key);
          const scheduler = new ProjectAutomationScheduler(handle);
          const at = Date.parse(store.state(definition.id)?.nextCheckAt ?? new Date(now).toISOString());
          const retryAfterMs = Math.max(definition.intervalSeconds * 1_000, MIN_RETRY_MS);
          due.push({ key, at: this.notBefore(key, at, now, retryAfterMs), retryAfterMs, fire: () => scheduler.check(definition) });
        } else if (isScheduleAutomation(definition)) {
          const runner = new ScheduleRunner({ ...handle, launch: handle.launchSchedule, now: this.options.now });
          const at = runner.dueAt(definition);
          if (at === null) continue;
          due.push({ key, at: this.notBefore(key, at, now, MIN_RETRY_MS), retryAfterMs: MIN_RETRY_MS, fire: async () => {
            const outcome = await runner.fire(definition);
            // Schedules retain their due instant on contention. Use the workspace's
            // existing retry floor so a busy project cannot starve every other due item.
            if (outcome.result === 'lease-held') throw new Error('Scheduled task lease is held');
            return outcome;
          } });
        } else if (isTrackerAutomation(definition)) {
          if (!handle.tracker) continue;
          const scheduler = new ProjectTrackerAutomationScheduler(handle);
          const at = Date.parse(store.state(definition.id)?.nextCheckAt ?? new Date(now).toISOString());
          const retryAfterMs = Math.max(definition.intervalSeconds * 1000, MIN_RETRY_MS);
          due.push({ key, at: this.notBefore(key, at, now, retryAfterMs), retryAfterMs, fire: () => scheduler.check(definition) });
        }
      }
    }
    for (const key of this.retryAfter.keys()) if (!live.has(key)) this.retryAfter.delete(key);
    for (const key of this.disarmed.keys()) if (!live.has(key)) this.disarmed.delete(key);
    if (!due.length) {
      // An idle workspace is disarmed on purpose — unless a pending capability is the only gap:
      // a poll that could not resolve its remote must not wait on some unrelated edit to trigger
      // the next reschedule. A missing handle (#2041) stays unarmed: its retries hang off
      // reschedule triggers, not a timer of its own.
      if (pendingCapability) {
        const generation = this.scheduleGeneration;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = undefined;
          if (generation !== this.scheduleGeneration) return;
          this.recheck();
        }, RECHECK_INTERVAL_MS);
        return;
      }
      if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
      return;
    }
    due.sort((a, b) => a.at - b.at);
    const next = due[0]!;
    // A repairable skip must not wait out the whole queue: re-check in a minute so a transient
    // failure repairs itself instead of disarming the poll kind for good (#39). The recheck
    // only fires before the earliest due item; when one is already due the item fires instead.
    const recheckAt = repairable ? now + RECHECK_INTERVAL_MS : Infinity;
    const armAt = Math.min(next.at, recheckAt);
    const isRecheck = recheckAt < next.at;
    const wait = Math.max(0, armAt - now);
    // A check armed under an older generation may finish but never re-arm (#1736): its
    // `definition` is the superseded revision, and a second chain would escape `reschedule()`.
    const generation = this.scheduleGeneration;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (isRecheck) {
        this.recheck();
        return;
      }
      if (wait > MAX_TIMER_WAIT_MS) {
        // This is only an intermediate wake. Re-read due times and retry floors;
        // invoking fire here could consume an occurrence before its real due date.
        this.schedule();
        return;
      }
      void next.fire().then(
        () => { this.retryAfter.delete(next.key); },
        // Never re-arm a rejected item at its own past `at` (#983): that is a zero-delay spin, and
        // because one timer serves the whole workspace it also starves every other project until
        // something else moves the item forward. The floor is this workspace's own memory of the
        // failure — independent of whatever the project's store did or did not manage to persist.
        () => { this.retryAfter.set(next.key, (this.options.now?.() ?? Date.now()) + next.retryAfterMs); },
      ).finally(() => { if (generation === this.scheduleGeneration) this.schedule(); });
    }, Math.min(MAX_TIMER_WAIT_MS, wait));
  }

  /**
   * An item that just failed waits out its retry floor, however due its persisted state looks —
   * but never longer than its CURRENT retry span, so an edit that shortens the interval applies (#1736).
   */
  private notBefore(key: string, at: number, now: number, retryAfterMs: number): number {
    let floor = this.retryAfter.get(key);
    if (floor !== undefined && floor > now + retryAfterMs) this.retryAfter.set(key, floor = now + retryAfterMs);
    return Math.max(at, floor ?? 0);
  }
}
