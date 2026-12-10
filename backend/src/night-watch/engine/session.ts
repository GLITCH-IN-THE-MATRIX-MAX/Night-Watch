/**
 * One night: ordering, gap timers, duplicates and the serial dispatcher
 * (docs/SPEC_REFERENCE.md section 6).
 *
 * The shape of the concurrency here matters more than anything else in this file:
 *
 *   - Requests never process their own event. They record it, wake the dispatcher, and
 *     await a promise. A single dispatcher loop per session owns execution, which is what
 *     makes per-session processing strictly serial and balances exact under a rush burst.
 *   - No lock is ever held across an await of a response promise. The bookkeeping is
 *     synchronous (JavaScript gives us that for free inside one tick) and the awaiting
 *     happens outside it.
 *   - Pending, in-flight, processed and skipped seqs are tracked separately, so a late copy
 *     can always be told apart from a duplicate, and a duplicate from a fresh arrival.
 */

import { performance } from 'node:perf_hooks';
import { REQUEST_BUDGET_MS } from '../domain/deadline.js';
import { ApiError, PAYLOAD_MISMATCH, REQUEST_TIMEOUT, STALE_SEQ } from '../domain/errors.js';
import { canonicalPayload } from '../domain/json.js';
import type { CompiledRuleset, NwEvent, StoredResponse } from '../domain/models.js';
import { Ledger } from './ledger.js';

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** An event waiting in the reorder buffer, with everyone who is waiting for its answer. */
interface PendingSlot {
  readonly event: NwEvent;
  readonly canonical: string;
  readonly waiters: Deferred<StoredResponse>[];
  readonly deadline: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** What the session needs in order to actually execute an event. */
export type EventExecutor = (event: NwEvent, session: Session, deadline: number) => Promise<StoredResponse>;

export class Session {
  readonly sessionId: string;
  ledger: Ledger;
  ruleset: CompiledRuleset;
  gapTimeoutMs: number;

  /** seq 1 is SESSION_START and is processed by the request that creates the session. */
  private nextExpectedSeq = 2;
  private readonly pending = new Map<number, PendingSlot>();
  /**
   * The seq currently being executed, with its waiters.
   *
   * This has to be a slot rather than a bare set: a duplicate that lands while the original
   * is mid-execution finds nothing in `processed` (not committed yet) and nothing in
   * `pending` (already popped), and would otherwise queue a second slot for a seq the
   * dispatcher has already moved past -- a request that never answers.
   */
  private readonly inFlight = new Map<number, PendingSlot>();
  private readonly processed = new Map<number, StoredResponse>();
  private readonly skipped = new Set<number>();
  /** Processed events in seq order. Features read this; it never holds a duplicate. */
  readonly history: NwEvent[] = [];

  private dispatching = false;
  private gapTimer: ReturnType<typeof setTimeout> | null = null;
  /** The seq the current gap timer is waiting for, so a stale timer can be ignored. */
  private gapTimerFor: number | null = null;

  constructor(params: {
    sessionId: string;
    ledger: Ledger;
    ruleset: CompiledRuleset;
    gapTimeoutMs: number;
    executor: EventExecutor;
  }) {
    this.sessionId = params.sessionId;
    this.ledger = params.ledger;
    this.ruleset = params.ruleset;
    this.gapTimeoutMs = params.gapTimeoutMs;
    this.execute = params.executor;
  }

  private readonly execute: EventExecutor;

  // -------------------------------------------------------------------------------------
  // Bookkeeping used by the controller for seq 1
  // -------------------------------------------------------------------------------------

  /**
   * Record the answer for an event the caller processed itself (SESSION_START).
   *
   * The canonical payload is derived here rather than taken from the caller, so duplicate
   * detection can never depend on an executor remembering to echo it back.
   */
  recordProcessed(event: NwEvent, response: StoredResponse): void {
    this.processed.set(event.seq, {
      ...response,
      canonical: canonicalPayload(event.raw as Record<string, unknown>),
    });
    this.history.push(event);
    if (event.seq >= this.nextExpectedSeq) this.nextExpectedSeq = event.seq + 1;
  }

  storedFor(seq: number): StoredResponse | undefined {
    return this.processed.get(seq);
  }

  eventBySeq(seq: number): NwEvent | undefined {
    return this.history.find((event) => event.seq === seq);
  }

  get expectedSeq(): number {
    return this.nextExpectedSeq;
  }

  wasSkipped(seq: number): boolean {
    return this.skipped.has(seq);
  }

  // -------------------------------------------------------------------------------------
  // Submitting an event
  // -------------------------------------------------------------------------------------

  /**
   * Hand an event to the night and wait for its answer.
   *
   * Everything up to the `await` is synchronous, so two concurrent deliveries can never
   * interleave inside the bookkeeping.
   */
  submit(event: NwEvent, deadline = performance.now() + REQUEST_BUDGET_MS): Promise<StoredResponse> {
    const canonical = canonicalPayload(event.raw as Record<string, unknown>);
    const seq = event.seq;

    // Already answered: replay it, or reject a different payload under the same seq.
    const stored = this.processed.get(seq);
    if (stored) {
      if (stored.canonical !== canonical) throw new ApiError(PAYLOAD_MISMATCH);
      return Promise.resolve(stored);
    }

    // Waiting in the buffer, or being executed right now: join the original's waiters.
    const slot = this.pending.get(seq) ?? this.inFlight.get(seq);
    if (slot) {
      if (slot.canonical !== canonical) throw new ApiError(PAYLOAD_MISMATCH);
      const waiter = deferred<StoredResponse>();
      slot.waiters.push(waiter);
      return waiter.promise;
    }

    // Given up after a gap timeout, or the night has simply moved past it.
    if (this.skipped.has(seq) || seq < this.nextExpectedSeq) {
      throw new ApiError(STALE_SEQ);
    }

    const waiter = deferred<StoredResponse>();
    const pending: PendingSlot = { event, canonical, waiters: [waiter], deadline };
    this.pending.set(seq, pending);
    pending.timer = setTimeout(() => this.expire(pending), Math.max(0, deadline - performance.now()));
    this.kickDispatcher();
    return waiter.promise;
  }

  private expire(slot: PendingSlot): void {
    const { seq } = slot.event;
    if (this.processed.has(seq)) return;
    clearTimeout(slot.timer);
    this.pending.delete(seq);
    const answer: StoredResponse = {
      status: 504,
      body: Object.freeze({ error: REQUEST_TIMEOUT }),
      canonical: slot.canonical,
    };
    this.processed.set(seq, answer);
    for (const waiter of slot.waiters) waiter.resolve(answer);
    this.kickDispatcher();
  }

  // -------------------------------------------------------------------------------------
  // The dispatcher: one loop per session, strictly in seq order
  // -------------------------------------------------------------------------------------

  private kickDispatcher(): void {
    if (this.dispatching) return;
    this.dispatching = true;
    void this.drain();
  }

  private async drain(): Promise<void> {
    try {
      for (;;) {
        const seq = this.nextExpectedSeq;
        // A request can expire while it is still waiting on an earlier gap.
        if (this.processed.has(seq)) {
          this.clearGapTimer();
          this.nextExpectedSeq = seq + 1;
          continue;
        }
        const slot = this.pending.get(seq);
        if (!slot) {
          // Blocked. Arm a timer for the missing seq if anything is still waiting.
          this.armGapTimer();
          return;
        }

        this.clearGapTimer();
        if (performance.now() >= slot.deadline) {
          this.expire(slot);
          continue;
        }
        this.pending.delete(seq);
        // Stays reachable for the whole await, so a duplicate landing mid-execution joins
        // these waiters instead of queueing a slot nobody will ever drain.
        this.inFlight.set(seq, slot);

        let response: StoredResponse;
        try {
          response = await this.execute(slot.event, this, slot.deadline);
        } catch (error) {
          if (error instanceof ApiError && error.code === REQUEST_TIMEOUT) {
            this.expire(slot);
            continue;
          }
          // An unexpected failure must not strand the waiters or wedge the night. Answer
          // this event with a 500 and keep the sequence moving: one lost event is far
          // cheaper than a session that never advances again.
          // eslint-disable-next-line no-console
          console.error(`[night-watch] seq ${seq} failed to execute`, error);
          response = {
            status: 500,
            body: Object.freeze({ error: 'INTERNAL' }),
            canonical: slot.canonical,
          };
        } finally {
          this.inFlight.delete(seq);
          clearTimeout(slot.timer);
        }

        if (this.processed.has(seq)) continue; // The HTTP deadline expired during execution.

        // Commit: store, append to history, advance. A duplicate that arrives from here on
        // replays this exact answer. The canonical payload comes from the slot, not from
        // the executor, so payload identity is owned in one place.
        const committed: StoredResponse = { ...response, canonical: slot.canonical };
        this.processed.set(seq, committed);
        this.history.push(slot.event);
        this.nextExpectedSeq = seq + 1;

        for (const waiter of slot.waiters) waiter.resolve(committed);
      }
    } finally {
      this.dispatching = false;
      // A submission that landed while the loop was finishing must not be stranded.
      if (this.pending.has(this.nextExpectedSeq)) this.kickDispatcher();
    }
  }

  // -------------------------------------------------------------------------------------
  // Gap timers: one per missing seq
  // -------------------------------------------------------------------------------------

  private armGapTimer(): void {
    if (this.pending.size === 0) {
      this.clearGapTimer();
      return;
    }
    const missing = this.nextExpectedSeq;
    if (this.gapTimer && this.gapTimerFor === missing) return;

    this.clearGapTimer();
    this.gapTimerFor = missing;
    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      this.gapTimerFor = null;
      // Give up on this seq only if it still has not arrived.
      if (this.nextExpectedSeq === missing && !this.pending.has(missing)) {
        this.skipped.add(missing);
        this.nextExpectedSeq = missing + 1;
        this.kickDispatcher();
      }
    }, this.gapTimeoutMs);
    // Never keep the process alive just for a gap timer.
    this.gapTimer.unref?.();
  }

  private clearGapTimer(): void {
    if (this.gapTimer) {
      clearTimeout(this.gapTimer);
      this.gapTimer = null;
      this.gapTimerFor = null;
    }
  }

  /** Release timers when a night is torn down. */
  dispose(): void {
    this.clearGapTimer();
    for (const slot of this.pending.values()) clearTimeout(slot.timer);
    for (const slot of this.inFlight.values()) clearTimeout(slot.timer);
  }
}
