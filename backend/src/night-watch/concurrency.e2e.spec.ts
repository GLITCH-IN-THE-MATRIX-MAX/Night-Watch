/**
 * Rush hour and isolation, over real HTTP.
 *
 * Two things are being proved here that no unit test can prove: that ~30 requests landing on
 * one account at the same moment still produce exact balances, and that two nights using the
 * same account ids and the same seq numbers never see each other's money.
 */

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../app.module.js';

const CUSTOMER = {
  id: 'C-500',
  segment: 'SALARIED',
  age_band: '26-35',
  account_age_days: 900,
  last_active_days: 2,
  avg_monthly_out: 50_000,
  home_geo: 'Dhaka',
};

function sessionStart(sessionId: string, balance: number) {
  return {
    session_id: sessionId,
    seq: 1,
    type: 'SESSION_START',
    ts: '2026-12-10T22:30:00+06:00',
    received_at: '2026-12-10T22:30:00+06:00',
    config: {
      night_start: '2026-12-10T22:30:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 5,
      gap_timeout_ms: 300,
      accounts: [{ account_id: 'A-500', customer_id: 'C-500', balance }],
      rules: { version: 'R-1', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] },
    },
  };
}

function cashout(sessionId: string, seq: number, amount: number) {
  const minute = String(seq % 60).padStart(2, '0');
  return {
    session_id: sessionId,
    seq,
    type: 'MFS_CASHOUT',
    ts: `2026-12-10T23:${minute}:00+06:00`,
    received_at: `2026-12-10T23:${minute}:02+06:00`,
    customer: CUSTOMER,
    account_id: 'A-500',
    amount,
    agent_id: `AG-${seq}`,
    geo: 'Dhaka',
  };
}

describe('rush hour and isolation', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    app.use(express.raw({ type: () => true, limit: '4mb' }));
    await app.init();
    await app.listen(0);
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  async function send(event: Record<string, unknown>) {
    const response = await fetch(`${baseUrl}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(event),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  it('keeps balances exact when thirty cash-outs land at once', async () => {
    const sessionId = 'S-RUSH';
    await send(sessionStart(sessionId, 100_000));

    // 30 withdrawals of 1000, fired together and deliberately shuffled on the wire.
    const seqs = Array.from({ length: 30 }, (_, i) => i + 2);
    const shuffled = [...seqs].sort(() => Math.random() - 0.5);
    const answers = await Promise.all(shuffled.map((seq) => send(cashout(sessionId, seq, 1_000))));

    expect(answers.every((a) => a.status === 200)).toBe(true);

    // Every event is answered exactly once, and the balances form the exact descending
    // ladder 99000, 98000, ... 70000 with no value repeated or skipped.
    const balances = answers.map((a) => Number(a.body.balance_after)).sort((a, b) => b - a);
    const expected = seqs.map((_, index) => 100_000 - (index + 1) * 1_000);
    expect(balances).toEqual(expected);
  });

  it('declines only the withdrawals that genuinely run out of money', async () => {
    const sessionId = 'S-DRAIN';
    await send(sessionStart(sessionId, 5_000));

    // Six withdrawals of 1000 against a balance of 5000: five approve, one declines.
    const answers = await Promise.all(
      [2, 3, 4, 5, 6, 7].map((seq) => send(cashout(sessionId, seq, 1_000))),
    );
    const declined = answers.filter((a) => a.body.decision === 'DECLINE');
    expect(declined).toHaveLength(1);
    expect(declined[0].body.reason_codes).toEqual(['INSUFFICIENT_FUNDS']);
    expect(Math.min(...answers.map((a) => Number(a.body.balance_after)))).toBe(0);
  });

  it('never lets two nights with identical ids and seqs see each other', async () => {
    const first = 'S-ISO-1';
    const second = 'S-ISO-2';
    await Promise.all([send(sessionStart(first, 10_000)), send(sessionStart(second, 90_000))]);

    // Same account id, same seq numbers, different nights.
    const [a, b] = await Promise.all([
      send(cashout(first, 2, 1_000)),
      send(cashout(second, 2, 1_000)),
    ]);

    expect(Number(a.body.balance_after)).toBe(9_000);
    expect(Number(b.body.balance_after)).toBe(89_000);
  });

  it('runs many nights at the same time without interleaving their ledgers', async () => {
    const nights = Array.from({ length: 10 }, (_, i) => `S-MULTI-${i}`);
    await Promise.all(nights.map((id, i) => send(sessionStart(id, 10_000 + i * 1_000))));

    const results = await Promise.all(
      nights.map(async (id, i) => {
        const answer = await send(cashout(id, 2, 500));
        return { id, i, balance: Number(answer.body.balance_after) };
      }),
    );

    for (const { i, balance } of results) {
      expect(balance).toBe(10_000 + i * 1_000 - 500);
    }
  });

  it('answers an unknown account without touching any night', async () => {
    const sessionId = 'S-UNKNOWN-ACCT';
    await send(sessionStart(sessionId, 10_000));
    const answer = await send({ ...cashout(sessionId, 2, 100), account_id: 'A-NOPE' });
    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({ error: 'UNKNOWN_ACCOUNT' });

    // That seq is still free: the valid event may arrive later and must be processed.
    const later = await send(cashout(sessionId, 2, 100));
    expect(later.status).toBe(200);
    expect(Number(later.body.balance_after)).toBe(9_900);
  });

  it('skips a dropped seq after the gap timeout and answers the ones behind it', async () => {
    const sessionId = 'S-GAP';
    await send(sessionStart(sessionId, 10_000)); // gap_timeout_ms is 300 in this config

    const started = Date.now();
    const answer = await send(cashout(sessionId, 3, 1_000)); // seq 2 never arrives
    const elapsed = Date.now() - started;

    expect(answer.status).toBe(200);
    expect(Number(answer.body.balance_after)).toBe(9_000);
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(8_000);

    // The late copy of the abandoned seq is refused and changes nothing.
    const late = await send(cashout(sessionId, 2, 1_000));
    expect(late.status).toBe(409);
    expect(late.body).toEqual({ error: 'STALE_SEQ' });
  });
});
