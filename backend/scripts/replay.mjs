#!/usr/bin/env node
/**
 * Night Watch HTTP Replay & Concurrency Stress Harness
 *
 * Zero-dependency Node 20+ script for verifying a running local or deployed HTTPS instance
 * against Night 0 (including out-of-order waves) and hidden-test concurrency/edge probes.
 *
 * Usage:
 *   node scripts/replay.mjs --base http://localhost:3000 --night ../fixtures/Night_Watch_Night_0.json
 *   node scripts/replay.mjs --base https://your-app.up.railway.app --night ../fixtures/Night_Watch_Night_0.json --stress
 */

import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = {
    base: 'http://localhost:3000',
    night: resolve(process.cwd(), '../fixtures/Night_Watch_Night_0.json'),
    stress: false,
    oooDelayMs: 60,
    timeoutMs: 8000,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--base' && argv[i + 1]) args.base = argv[++i].replace(/\/+$/, '');
    else if (flag === '--night' && argv[i + 1]) args.night = resolve(process.cwd(), argv[++i]);
    else if (flag === '--stress') args.stress = true;
    else if (flag === '--ooo-delay-ms' && argv[i + 1]) args.oooDelayMs = Number(argv[++i]);
    else if (flag === '--timeout-ms' && argv[i + 1]) args.timeoutMs = Number(argv[++i]);
  }
  return args;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

async function checkHealth(base, timeoutMs) {
  const start = performance.now();
  const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  const ms = Math.round(performance.now() - start);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // handled below
  }
  const ok = res.status === 200 && json && json.status === 'ok';
  console.log(`[HEALTH] ${ok ? 'PASS' : 'FAIL'} status=${res.status} body=${text} (${ms}ms)`);
  return ok;
}

async function postRaw(base, rawText, timeoutMs, contentType = 'application/json') {
  const start = performance.now();
  const res = await fetch(`${base}/decide`, {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body: rawText,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  const ms = Math.round(performance.now() - start);
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = { __raw: text };
  }
  return { status: res.status, body, text, ms };
}

async function postEvent(base, event, timeoutMs) {
  return postRaw(base, JSON.stringify(event), timeoutMs);
}

// ---------------------------------------------------------------------------
// Deep equality + field-by-field comparison (per Spec §15.1)
// ---------------------------------------------------------------------------

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, idx) => deepEqual(v, b[idx]));
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    if (!deepEqual(ka, kb)) return false;
    return ka.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

function compareDelivery(expected, actual) {
  const checks = [];
  const push = (field, exp, act) => {
    checks.push({ field, ok: deepEqual(exp, act), expected: exp, actual: act });
  };

  push('status', expected.status, actual.status);

  if (expected.status === 200) {
    const eb = expected.body ?? {};
    const ab = actual.body ?? {};
    for (const key of ['decision', 'reason_codes', 'matched_rules', 'actions']) {
      push(key, eb[key], ab[key]);
    }
    if ('balance_after' in eb) {
      push('balance_after', eb.balance_after, ab.balance_after);
    } else if ('balance_after' in ab) {
      push('balance_after', undefined, ab.balance_after);
    }
    if ('facts' in eb) {
      const expFacts = eb.facts ?? {};
      const actFacts = ab.facts ?? {};
      const allKeys = new Set([...Object.keys(expFacts), ...Object.keys(actFacts)]);
      for (const k of allKeys) {
        push(`facts.${k}`, expFacts[k], actFacts[k]);
      }
    } else if ('facts' in ab) {
      push('facts', undefined, ab.facts);
    }
    if ('explanation' in eb) {
      const hasExpl = typeof ab.explanation === 'string' && ab.explanation.length > 0;
      push('explanation(present)', true, hasExpl);
    }
  } else {
    push('error', expected.body?.error, actual.body?.error);
  }

  return checks;
}

// ---------------------------------------------------------------------------
// Night fixture replay (supports seq + ooo waves)
// ---------------------------------------------------------------------------

async function runNightReplay(args) {
  const raw = await readFile(args.night, 'utf8');
  const fixture = JSON.parse(raw);
  const freshSessionId = `NW-${randomUUID().slice(0, 8)}`;

  console.log(`\n=== Replay: ${fixture.night ?? args.night} | session_id=${freshSessionId} ===`);

  const deliveries = fixture.deliveries.map((d) => ({
    ...d,
    event: { ...d.event, session_id: freshSessionId },
  }));

  const results = new Map(); // seq -> { delivery, actual }

  for (let i = 0; i < deliveries.length; ) {
    const current = deliveries[i];

    if (current.wave === 'ooo') {
      const blockIdx = current.block ?? 0;
      const blockDeliveries = [];
      while (i < deliveries.length && deliveries[i].wave === 'ooo' && (deliveries[i].block ?? 0) === blockIdx) {
        blockDeliveries.push(deliveries[i]);
        i += 1;
      }

      const waveMeta = fixture.waves?.[blockIdx];
      const bySeq = new Map(blockDeliveries.map((d) => [d.event.seq, d]));
      const sendOrder = Array.isArray(waveMeta?.order)
        ? waveMeta.order.map((s) => bySeq.get(s)).filter(Boolean)
        : blockDeliveries;

      const promises = [];
      for (let k = 0; k < sendOrder.length; k += 1) {
        const d = sendOrder[k];
        if (k > 0 && args.oooDelayMs > 0) await sleep(args.oooDelayMs);
        promises.push(
          postEvent(args.base, d.event, args.timeoutMs).then((actual) => {
            results.set(d.event.seq, { delivery: d, actual });
          }),
        );
      }
      await Promise.all(promises);
    } else {
      const actual = await postEvent(args.base, current.event, args.timeoutMs);
      results.set(current.event.seq, { delivery: current, actual });
      i += 1;
    }
  }

  let totalChecks = 0;
  let passedChecks = 0;
  const diffs = [];

  for (const d of deliveries) {
    const entry = results.get(d.event.seq);
    const checks = compareDelivery(d, entry.actual);
    const passed = checks.filter((c) => c.ok).length;
    totalChecks += checks.length;
    passedChecks += passed;
    const allOk = passed === checks.length;

    const statusTag = allOk ? 'PASS' : 'FAIL';
    const warnSlow = entry.actual.ms > 7000 ? ' [SLOW!]' : '';
    console.log(
      `  seq=${String(d.event.seq).padStart(2)} ${d.event.type.padEnd(16)} ${statusTag} ` +
        `(${passed}/${checks.length}) http=${entry.actual.status} ${entry.actual.ms}ms${warnSlow}`,
    );

    for (const c of checks) {
      if (!c.ok) {
        diffs.push({
          seq: d.event.seq,
          type: d.event.type,
          field: c.field,
          expected: c.expected,
          actual: c.actual,
        });
      }
    }
  }

  if (diffs.length > 0) {
    console.log('\n--- Diffs ---');
    for (const diff of diffs) {
      console.log(
        `  seq=${diff.seq} (${diff.type}) ${diff.field}: expected=${JSON.stringify(diff.expected)} actual=${JSON.stringify(diff.actual)}`,
      );
    }
  }

  console.log(`\nReplay Score: ${passedChecks}/${totalChecks} checks passed.`);
  return passedChecks === totalChecks;
}

// ---------------------------------------------------------------------------
// Stress & Edge-Case HTTP Probes (--stress)
// ---------------------------------------------------------------------------

function makeCustomer(id = 'C-STRESS') {
  return {
    id,
    segment: 'SALARIED',
    age_band: '26-35',
    account_age_days: 365,
    last_active_days: 1,
    avg_monthly_out: 50000,
    home_geo: 'Dhaka',
  };
}

function dhakaTs(baseEpochSec, offsetSec) {
  const d = new Date((baseEpochSec + offsetSec + 6 * 3600) * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+06:00`;
}

async function runStressProbes(args) {
  console.log('\n=== Stress & Edge-Case HTTP Probes ===');
  let allPassed = true;
  const assertProbe = (name, ok, detail = '') => {
    console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ` — ${detail}` : ''}`);
    if (!ok) allPassed = false;
  };

  // 1. MALFORMED_JSON probe
  const badJson = await postRaw(args.base, '{not valid json', args.timeoutMs);
  assertProbe(
    'MALFORMED_JSON returns 400 {"error":"MALFORMED_JSON"}',
    badJson.status === 400 && badJson.body?.error === 'MALFORMED_JSON',
    `got ${badJson.status} ${badJson.text}`,
  );

  // 2. Rush hour: 30 parallel shuffled transfers on one account + 2 isolated sessions
  const runRush = async (label, opening, amount, count) => {
    const sid = `STRESS-${label}-${randomUUID().slice(0, 6)}`;
    const t0 = Math.floor(Date.UTC(2026, 11, 10, 16, 0, 0) / 1000); // 22:00+06:00

    const startRes = await postEvent(
      args.base,
      {
        session_id: sid,
        seq: 1,
        type: 'SESSION_START',
        ts: dhakaTs(t0, 0),
        received_at: dhakaTs(t0, 0),
        config: {
          night_start: dhakaTs(t0, 0),
          night_end: dhakaTs(t0, 6 * 3600),
          hold_capacity_per_hour: 5,
          gap_timeout_ms: 1500,
          accounts: [{ account_id: 'A-SHARED', customer_id: 'C-SHARED', balance: opening }],
          rules: { version: 'R-STRESS', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] },
        },
      },
      args.timeoutMs,
    );
    if (startRes.status !== 200) {
      return { ok: false, detail: `SESSION_START failed: ${startRes.status} ${startRes.text}` };
    }

    const seqs = Array.from({ length: count }, (_, idx) => idx + 2);
    // Deterministic shuffle
    for (let i = seqs.length - 1; i > 0; i -= 1) {
      const j = (i * 7 + 3) % (i + 1);
      [seqs[i], seqs[j]] = [seqs[j], seqs[i]];
    }

    const replies = await Promise.all(
      seqs.map(async (seq, idx) => {
        await sleep((idx % 10) * 5);
        const res = await postEvent(
          args.base,
          {
            session_id: sid,
            seq,
            type: 'TRANSFER',
            ts: dhakaTs(t0, seq * 5),
            received_at: dhakaTs(t0, seq * 5 + 1),
            customer: makeCustomer('C-SHARED'),
            account_id: 'A-SHARED',
            amount,
            rail: 'NPSB',
            device_id: 'D-1',
            geo: 'Dhaka',
            counterparty: { account_id: 'X-1', bank: 'Bank', name: 'Payee', first_seen: null },
          },
          args.timeoutMs,
        );
        return { seq, res };
      }),
    );

    const bySeq = new Map(replies.map((r) => [r.seq, r.res]));
    const maxMs = Math.max(...replies.map((r) => r.res.ms));
    for (let seq = 2; seq <= count + 1; seq += 1) {
      const r = bySeq.get(seq);
      const expectedBal = opening - (seq - 1) * amount;
      if (r.status !== 200 || r.body?.balance_after !== expectedBal) {
        return {
          ok: false,
          detail: `seq=${seq} expected bal=${expectedBal}, got status=${r.status} bal=${r.body?.balance_after}`,
        };
      }
    }

    // Duplicate + PAYLOAD_MISMATCH checks on seq 2
    const dupEvent = {
      session_id: sid,
      seq: 2,
      type: 'TRANSFER',
      ts: dhakaTs(t0, 10),
      received_at: dhakaTs(t0, 999), // different received_at must still match!
      customer: makeCustomer('C-SHARED'),
      account_id: 'A-SHARED',
      amount,
      rail: 'NPSB',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: { account_id: 'X-1', bank: 'Bank', name: 'Payee', first_seen: null },
    };
    const dupRes = await postEvent(args.base, dupEvent, args.timeoutMs);
    if (dupRes.status !== 200 || dupRes.body?.balance_after !== opening - amount) {
      return { ok: false, detail: `duplicate replay failed: ${dupRes.status} ${dupRes.text}` };
    }

    const mismatchRes = await postEvent(args.base, { ...dupEvent, amount: amount + 1 }, args.timeoutMs);
    if (mismatchRes.status !== 409 || mismatchRes.body?.error !== 'PAYLOAD_MISMATCH') {
      return { ok: false, detail: `PAYLOAD_MISMATCH failed: ${mismatchRes.status} ${mismatchRes.text}` };
    }

    return { ok: true, detail: `30 shuffled transfers exact (max ${maxMs}ms) + dup + PAYLOAD_MISMATCH` };
  };

  // Run two sessions with identical account IDs and seqs concurrently (isolation + concurrency)
  const [rushA, rushB] = await Promise.all([
    runRush('A', 100000, 1000, 30),
    runRush('B', 200000, 2500, 30),
  ]);
  assertProbe('Concurrency + Isolation (Session A: 30 parallel)', rushA.ok, rushA.detail);
  assertProbe('Concurrency + Isolation (Session B: 30 parallel, same A-SHARED)', rushB.ok, rushB.detail);

  // 3. Gap timeout (300ms fast session) + STALE_SEQ
  const gapSid = `GAP-${randomUUID().slice(0, 6)}`;
  const t0 = Math.floor(Date.UTC(2026, 11, 10, 16, 0, 0) / 1000);
  await postEvent(
    args.base,
    {
      session_id: gapSid,
      seq: 1,
      type: 'SESSION_START',
      ts: dhakaTs(t0, 0),
      received_at: dhakaTs(t0, 0),
      config: {
        night_start: dhakaTs(t0, 0),
        night_end: dhakaTs(t0, 6 * 3600),
        hold_capacity_per_hour: 5,
        gap_timeout_ms: 300,
        accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 10000 }],
        rules: { version: 'R-GAP', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] },
      },
    },
    args.timeoutMs,
  );
  // Skip seq 2, send seq 3
  const seq3 = await postEvent(
    args.base,
    {
      session_id: gapSid,
      seq: 3,
      type: 'SIM_SWAP',
      ts: dhakaTs(t0, 30),
      received_at: dhakaTs(t0, 30),
      customer: makeCustomer('C-1'),
    },
    args.timeoutMs,
  );
  assertProbe(
    'Gap timeout skips missing seq 2 and processes seq 3',
    seq3.status === 200 && seq3.body?.decision === 'ACK' && seq3.ms >= 250,
    `status=${seq3.status} (${seq3.ms}ms)`,
  );
  const late2 = await postEvent(
    args.base,
    {
      session_id: gapSid,
      seq: 2,
      type: 'SIM_SWAP',
      ts: dhakaTs(t0, 20),
      received_at: dhakaTs(t0, 90),
      customer: makeCustomer('C-1'),
    },
    args.timeoutMs,
  );
  assertProbe(
    'Late arrival of skipped seq 2 returns 409 STALE_SEQ',
    late2.status === 409 && late2.body?.error === 'STALE_SEQ',
    `got ${late2.status} ${late2.text}`,
  );

  return allPassed;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv);
  console.log(`Target: ${args.base}`);

  const healthOk = await checkHealth(args.base, args.timeoutMs);
  const replayOk = await runNightReplay(args);
  const stressOk = args.stress ? await runStressProbes(args) : true;

  if (!healthOk || !replayOk || !stressOk) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Fatal harness error:', err);
  process.exit(1);
});
