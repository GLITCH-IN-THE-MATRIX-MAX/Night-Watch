/** Night 0 over HTTP with the published ASTs supplied by an offline LLM client. */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../app.module.js';
import { parseLossless } from './domain/json.js';
import { FallbackLlmClient, type LlmClient } from './rules/llm.js';

// Both phrasings of R-ATO-02 translate to the same official AST.
const offlineLlm: LlmClient = {
  async completeJson(_systemPrompt, prompt) {
    const recentSwap = { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 };
    if (prompt.includes('failed to log in')) {
      return JSON.stringify({
        when: { all: [{ fact: 'f.failed_logins_45m', op: 'gte', value: 2 }, recentSwap] },
        then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false },
        stop: false,
      });
    }
    if (prompt.includes('50000 Taka')) {
      return JSON.stringify({
        when: {
          all: [
            recentSwap,
            { fact: 'counterparty.is_new', op: 'eq', value: true },
            {
              any: [
                { fact: 'event.amount', op: 'gte', value: 50000 },
                { fact: 'f.out_count_10m', op: 'gte', value: 1 },
              ],
            },
          ],
        },
        then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
        stop: true,
      });
    }
    throw new Error('Unexpected Night 0 rule');
  },
};

interface Delivery {
  event: Record<string, unknown>;
  wave: 'seq' | 'ooo';
  block?: number;
  status: number;
  body: Record<string, unknown>;
}

interface NightFixture {
  night: string;
  waves: { kind: string; order: number[] }[];
  deliveries: Delivery[];
}

const FIXTURE_PATH = join(process.cwd(), '..', 'fixtures', 'Night_Watch_Night_0.json');
const night = parseLossless(readFileSync(FIXTURE_PATH, 'utf8')) as unknown as NightFixture;

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

describe('Night 0 replay over HTTP', () => {
  let app: INestApplication;
  let baseUrl: string;
  const answers = new Map<number, Answer>();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(FallbackLlmClient)
      .useValue(offlineLlm)
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    app.use(express.raw({ type: () => true, limit: '4mb' }));
    await app.init();
    await app.listen(0);
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  async function send(event: Record<string, unknown>): Promise<Answer> {
    const response = await fetch(`${baseUrl}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(event),
    });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
  }

  it('health answers before the night starts', async () => {
    const response = await fetch(`${baseUrl}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('replays every delivery in its wave', async () => {
    // Group the out-of-order deliveries by block so each block can be fired concurrently
    // in the order the fixture dictates.
    const oooBlocks = new Map<number, Delivery[]>();
    for (const delivery of night.deliveries) {
      if (delivery.wave === 'ooo') {
        const block = delivery.block ?? 0;
        if (!oooBlocks.has(block)) oooBlocks.set(block, []);
        oooBlocks.get(block)!.push(delivery);
      }
    }

    const firedBlocks = new Set<number>();

    for (const delivery of night.deliveries) {
      if (delivery.wave === 'seq') {
        const answer = await send(delivery.event);
        answers.set(delivery.event.seq as number, answer);
        continue;
      }

      const block = delivery.block ?? 0;
      if (firedBlocks.has(block)) continue;
      firedBlocks.add(block);

      // The wave's `order` lists the seqs in the order the grader puts them on the wire,
      // staggered by under 100 ms. Seq 4 goes first, seq 3 right behind it.
      const order = night.waves[block]?.order ?? [];
      const members = oooBlocks.get(block) ?? [];
      const inFlight = order.map(async (seq, index) => {
        const member = members.find((d) => d.event.seq === seq);
        if (!member) return;
        await new Promise((resolve) => setTimeout(resolve, index * 40));
        answers.set(seq, await send(member.event));
      });
      await Promise.all(inFlight);
    }

    expect(answers.size).toBe(night.deliveries.length);
  }, 15_000);

  it('matches every graded field and supplies a money-event explanation', () => {
    for (const delivery of night.deliveries) {
      const seq = delivery.event.seq as number;
      const answer = answers.get(seq)!;
      expect(answer.status, `status for seq ${seq}`).toBe(delivery.status);
      if ('explanation' in delivery.body) {
        const { explanation, ...actual } = answer.body;
        const { explanation: _officialWording, ...expected } = delivery.body;
        expect(explanation, `explanation for seq ${seq}`).toEqual(expect.stringMatching(/\S/));
        expect(actual, `body for seq ${seq}`).toEqual(expected);
      } else {
        expect(answer.body, `body for seq ${seq}`).toEqual(delivery.body);
      }
    }
  });

  it('replays a duplicate delivery with the identical answer', async () => {
    const first = night.deliveries.find((d) => d.wave === 'seq' && d.event.seq === 2);
    expect(first).toBeDefined();
    const replay = await send(first!.event);
    expect(replay).toEqual(answers.get(2));
  });

  it('rejects the same seq carrying a different payload', async () => {
    const original = night.deliveries.find((d) => d.event.seq === 2)!;
    const mutated = { ...original.event, geo: 'Khulna' };
    const answer = await send(mutated);
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({ error: 'PAYLOAD_MISMATCH' });
  });
});
