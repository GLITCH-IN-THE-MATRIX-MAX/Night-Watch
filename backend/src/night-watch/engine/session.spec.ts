import { describe, expect, it, vi } from 'vitest';

import { ApiError } from '../domain/errors.js';
import type { CompiledRuleset, NwEvent, StoredResponse } from '../domain/models.js';
import { parseTs } from '../domain/time.js';
import { Ledger } from './ledger.js';
import { Session } from './session.js';

const EMPTY_RULESET: CompiledRuleset = {
  version: 'R-1',
  defaultDecision: 'APPROVE',
  defaultReason: 'NONE',
  rules: [],
  ordered: [],
  reportedFacts: [],
  referencedFacts: new Set<string>(),
};

function event(seq: number, overrides: Record<string, unknown> = {}): NwEvent {
  const raw: Record<string, unknown> = {
    session_id: 'S',
    seq,
    type: 'LOGIN',
    ts: '2026-12-10T22:40:00+06:00',
    received_at: '2026-12-10T22:40:02+06:00',
    ...overrides,
  };
  return {
    raw,
    sessionId: 'S',
    seq,
    type: 'LOGIN',
    ts: parseTs(raw.ts as string),
  };
}

function ackFor(seq: number): StoredResponse {
  return {
    status: 200,
    body: Object.freeze({ decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [], seqEcho: seq }) as never,
    canonical: '',
  };
}

interface Harness {
  session: Session;
  order: number[];
  concurrent: number;
  maxConcurrent: number;
}

function harness(options: { gapTimeoutMs?: number; delayMs?: number } = {}): Harness {
  const state = { order: [] as number[], concurrent: 0, maxConcurrent: 0 };
  const session = new Session({
    sessionId: 'S',
    ledger: new Ledger([{ accountId: 'A-113', customerId: 'C-113', balance: 80_000n }], 5),
    ruleset: EMPTY_RULESET,
    gapTimeoutMs: options.gapTimeoutMs ?? 50,
    executor: async (ev) => {
      state.concurrent += 1;
      state.maxConcurrent = Math.max(state.maxConcurrent, state.concurrent);
      if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
      state.order.push(ev.seq);
      state.concurrent -= 1;
      return { status: 200, body: Object.freeze({ seq: ev.seq }) as never, canonical: '' };
    },
  });
  // seq 1 is handled by the controller before the dispatcher ever runs.
  session.recordProcessed(event(1), ackFor(1));
  return {
    session,
    get order() {
      return state.order;
    },
    get concurrent() {
      return state.concurrent;
    },
    get maxConcurrent() {
      return state.maxConcurrent;
    },
  } as Harness;
}

describe('ordering', () => {
  it('processes events in seq order even when they arrive reversed', async () => {
    const h = harness();
    // The Night 0 out-of-order wave: seq 4 is sent first, seq 3 just after. Seq 2 never
    // arrives here, so it is given up and the pair still runs 3 then 4.
    const fourth = h.session.submit(event(4));
    const third = h.session.submit(event(3));
    await Promise.all([third, fourth]);
    expect(h.order).toEqual([3, 4]);
    expect(h.session.wasSkipped(2)).toBe(true);
  });

  it('holds a future seq until the gap fills', async () => {
    const h = harness({ gapTimeoutMs: 10_000 });
    let resolved = false;
    const fourth = h.session.submit(event(4)).then(() => {
      resolved = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toBe(false); // still waiting for 2 and 3

    await h.session.submit(event(2));
    await h.session.submit(event(3));
    await fourth;
    expect(h.order).toEqual([2, 3, 4]);
  });

  it('never runs two events of the same session at once', async () => {
    const h = harness({ delayMs: 5 });
    await Promise.all([2, 3, 4, 5, 6].map((seq) => h.session.submit(event(seq))));
    expect(h.maxConcurrent).toBe(1);
    expect(h.order).toEqual([2, 3, 4, 5, 6]);
  });
});

describe('gap timeout', () => {
  it('gives up a missing seq and continues', async () => {
    const h = harness({ gapTimeoutMs: 30 });
    const third = h.session.submit(event(3)); // seq 2 never arrives
    await third;
    expect(h.order).toEqual([3]);
    expect(h.session.wasSkipped(2)).toBe(true);
    expect(h.session.expectedSeq).toBe(4);
  });

  it('skips several missing seqs, one timer each', async () => {
    const h = harness({ gapTimeoutMs: 20 });
    const sixth = h.session.submit(event(6)); // 2, 3, 4, 5 all missing
    await sixth;
    expect(h.order).toEqual([6]);
    for (const seq of [2, 3, 4, 5]) expect(h.session.wasSkipped(seq)).toBe(true);
  });

  it('does not give up a seq that arrives before the timer fires', async () => {
    const h = harness({ gapTimeoutMs: 60 });
    const third = h.session.submit(event(3));
    await new Promise((r) => setTimeout(r, 10));
    const second = h.session.submit(event(2));
    await Promise.all([second, third]);
    expect(h.order).toEqual([2, 3]);
    expect(h.session.wasSkipped(2)).toBe(false);
  });

  it('answers a held-back request well inside the eight second budget', async () => {
    const h = harness({ gapTimeoutMs: 30 });
    const started = performance.now();
    await h.session.submit(event(5)); // 2, 3, 4 missing -> three timers
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('expires a waiting event before executing it and replays its timeout to duplicates', async () => {
    const h = harness({ gapTimeoutMs: 1500 });
    const future = event(8);
    const first = h.session.submit(future, performance.now() + 30);
    const duplicate = h.session.submit(future);
    const answer = await first;
    expect(answer).toMatchObject({ status: 504, body: { error: 'REQUEST_TIMEOUT' } });
    expect(await duplicate).toBe(answer);
    expect(h.session.expectedSeq).toBe(2);
    expect(h.order).toEqual([]);

    for (let seq = 2; seq <= 7; seq++) await h.session.submit(event(seq));
    expect(await h.session.submit(future)).toBe(answer);
    await h.session.submit(event(9));
    expect(h.order).toEqual([2, 3, 4, 5, 6, 7, 9]);
    expect(h.session.history.map(({ seq }) => seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 9]);
  });
});

describe('stale copies', () => {
  it('rejects a late copy of a given-up seq', async () => {
    const h = harness({ gapTimeoutMs: 20 });
    await h.session.submit(event(3));
    expect(() => h.session.submit(event(2))).toThrowError(ApiError);
    try {
      await h.session.submit(event(2));
    } catch (error) {
      expect((error as ApiError).code).toBe('STALE_SEQ');
      expect((error as ApiError).status).toBe(409);
    }
  });

  it('rejects a seq the night has simply moved past', async () => {
    const h = harness();
    await h.session.submit(event(2));
    await h.session.submit(event(3));
    try {
      await h.session.submit(event(2, { ts: '2026-12-10T22:41:00+06:00' }));
      throw new Error('expected a rejection');
    } catch (error) {
      // Different payload for an already-processed seq is a mismatch, not a stale copy.
      expect((error as ApiError).code).toBe('PAYLOAD_MISMATCH');
    }
  });

  it('a given-up seq changes nothing about the night', async () => {
    const h = harness({ gapTimeoutMs: 20 });
    await h.session.submit(event(3));
    expect(() => h.session.submit(event(2))).toThrow();
    expect(h.session.history.map((e) => e.seq)).toEqual([1, 3]);
  });
});

describe('idempotency', () => {
  it('replays the stored answer for a duplicate of a processed seq', async () => {
    const h = harness();
    const first = await h.session.submit(event(2));
    const second = await h.session.submit(event(2));
    expect(second).toBe(first); // the very same frozen object
    expect(h.order).toEqual([2]); // executed once
  });

  it('ignores received_at when comparing payloads', async () => {
    const h = harness();
    const first = await h.session.submit(event(2));
    const later = await h.session.submit(event(2, { received_at: '2026-12-10T23:59:59+06:00' }));
    expect(later).toBe(first);
    expect(h.order).toEqual([2]);
  });

  it('rejects the same seq carrying a different payload', async () => {
    const h = harness();
    await h.session.submit(event(2));
    try {
      await h.session.submit(event(2, { geo: 'Khulna' }));
      throw new Error('expected a rejection');
    } catch (error) {
      expect((error as ApiError).code).toBe('PAYLOAD_MISMATCH');
      expect((error as ApiError).status).toBe(409);
    }
  });

  it('a duplicate arriving while the original is still buffered waits for the same answer', async () => {
    const h = harness({ gapTimeoutMs: 10_000 });
    const first = h.session.submit(event(4));
    const duplicate = h.session.submit(event(4));
    await h.session.submit(event(2));
    await h.session.submit(event(3));
    const [a, b] = await Promise.all([first, duplicate]);
    expect(b).toBe(a);
    expect(h.order).toEqual([2, 3, 4]); // seq 4 executed exactly once
  });

  it('rejects a conflicting payload for a seq that is still buffered', async () => {
    const h = harness({ gapTimeoutMs: 10_000 });
    void h.session.submit(event(4)).catch(() => undefined);
    try {
      await h.session.submit(event(4, { geo: 'Sylhet' }));
      throw new Error('expected a rejection');
    } catch (error) {
      expect((error as ApiError).code).toBe('PAYLOAD_MISMATCH');
    }
  });

  it('never adds a duplicate to history twice', async () => {
    const h = harness();
    await h.session.submit(event(2));
    await h.session.submit(event(2));
    expect(h.session.history.filter((e) => e.seq === 2)).toHaveLength(1);
  });
});

describe('duplicates arriving mid-execution', () => {
  /** A session whose executor blocks until the test lets it finish. */
  function blockingHarness() {
    const calls: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const session = new Session({
      sessionId: 'S',
      ledger: new Ledger([{ accountId: 'A', customerId: 'C', balance: 1_000n }], 5),
      ruleset: EMPTY_RULESET,
      gapTimeoutMs: 10_000,
      executor: async (ev) => {
        calls.push(ev.seq);
        await gate;
        return { status: 200, body: Object.freeze({ seq: ev.seq }) as never, canonical: '' };
      },
    });
    session.recordProcessed(event(1), ackFor(1));
    return { session, calls, release };
  }

  it('does not hang when a duplicate lands while the original is still executing', async () => {
    const h = blockingHarness();
    const original = h.session.submit(event(2));
    // Let the dispatcher pick it up and park inside the executor.
    await new Promise((r) => setTimeout(r, 10));
    expect(h.calls).toEqual([2]);

    const duplicate = h.session.submit(event(2));
    h.release();

    const [a, b] = await Promise.all([original, duplicate]);
    expect(b).toBe(a); // the same committed answer
    expect(h.calls).toEqual([2]); // executed exactly once
  });

  it('rejects a conflicting payload for a seq that is mid-execution', async () => {
    const h = blockingHarness();
    const original = h.session.submit(event(2));
    await new Promise((r) => setTimeout(r, 10));

    try {
      await h.session.submit(event(2, { geo: 'Barishal' }));
      throw new Error('expected a rejection');
    } catch (error) {
      expect((error as ApiError).code).toBe('PAYLOAD_MISMATCH');
    }
    h.release();
    await original;
  });

  it('does not strand later events behind the in-flight duplicate', async () => {
    const h = blockingHarness();
    const original = h.session.submit(event(2));
    await new Promise((r) => setTimeout(r, 10));
    const duplicate = h.session.submit(event(2));
    const third = h.session.submit(event(3));
    h.release();

    await Promise.all([original, duplicate, third]);
    expect(h.calls).toEqual([2, 3]);
    expect(h.session.expectedSeq).toBe(4);
  });
});

describe('an executor that throws', () => {
  it('settles the waiters and keeps the night moving', async () => {
    const calls: number[] = [];
    const session = new Session({
      sessionId: 'S',
      ledger: new Ledger([{ accountId: 'A', customerId: 'C', balance: 1_000n }], 5),
      ruleset: EMPTY_RULESET,
      gapTimeoutMs: 1_000,
      executor: async (ev) => {
        calls.push(ev.seq);
        if (ev.seq === 2) throw new Error('boom');
        return { status: 200, body: Object.freeze({ seq: ev.seq }) as never, canonical: '' };
      },
    });
    session.recordProcessed(event(1), ackFor(1));

    const failed = await session.submit(event(2));
    expect(failed.status).toBe(500);

    // The sequence advanced, so the next event is still answered.
    const next = await session.submit(event(3));
    expect(next.status).toBe(200);
    expect(calls).toEqual([2, 3]);
  });

  it('replays the same failure for a duplicate', async () => {
    const session = new Session({
      sessionId: 'S',
      ledger: new Ledger([{ accountId: 'A', customerId: 'C', balance: 1_000n }], 5),
      ruleset: EMPTY_RULESET,
      gapTimeoutMs: 1_000,
      executor: async () => {
        throw new Error('boom');
      },
    });
    session.recordProcessed(event(1), ackFor(1));
    const first = await session.submit(event(2));
    const second = await session.submit(event(2));
    expect(second).toBe(first);
  });
});

describe('rush hour', () => {
  it('keeps thirty concurrent arrivals in exact seq order', async () => {
    const h = harness();
    const seqs = Array.from({ length: 30 }, (_, i) => i + 2);
    const shuffled = [...seqs].sort(() => Math.random() - 0.5);
    await Promise.all(shuffled.map((seq) => h.session.submit(event(seq))));
    expect(h.order).toEqual(seqs);
    expect(h.maxConcurrent).toBe(1);
  });

  it('serialises even when execution yields to the event loop', async () => {
    const h = harness({ delayMs: 1 });
    const seqs = Array.from({ length: 20 }, (_, i) => i + 2);
    await Promise.all([...seqs].reverse().map((seq) => h.session.submit(event(seq))));
    expect(h.order).toEqual(seqs);
    expect(h.maxConcurrent).toBe(1);
  });
});

describe('teardown', () => {
  it('clears a pending gap timer on dispose', async () => {
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const h = harness({ gapTimeoutMs: 10_000 });
    void h.session.submit(event(5)).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 5));
    h.session.dispose();
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });
});
