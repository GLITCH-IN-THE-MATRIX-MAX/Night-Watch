/**
 * The 8 built-in facts and the memoising FactResolver used during rule evaluation.
 *
 * See docs/SPEC_REFERENCE.md section 9.
 */

import type { FactContext } from '../contracts.js';
import { isJsonInteger, narrow, toBigInt } from '../domain/json.js';
import {
  BENEFICIARY_ADD,
  MFS_CASHOUT,
  MONEY_OUT,
  TRANSFER,
  type NwEvent,
} from '../domain/models.js';
import {
  dhakaDayNumber,
  dhakaHour,
  minutesBetween,
  parseDateToDayNumber,
} from '../domain/time.js';
import { computeFeature } from './features.js';
import {
  BUILTIN_FACT_KEYWORDS,
  EVENT_FIELD_KEYWORDS,
  FEATURE_REGISTRY,
  REPORTABLE_KEYWORDS,
  getPath,
  getScopedField,
} from './keywords.js';

const GEO_MONEY_OUT: ReadonlySet<string> = new Set([TRANSFER, MFS_CASHOUT]);

function computeBuiltin(name: string, event: NwEvent, ctx: FactContext): unknown {
  const raw = event.raw;
  const isMoneyOut = MONEY_OUT.has(event.type);

  switch (name) {
    case 'account.balance':
      if (!isMoneyOut || ctx.balanceBefore === null) return null;
      return narrow(ctx.balanceBefore);

    case 'txn.hour':
      if (!isMoneyOut) return null;
      return dhakaHour(event.ts);

    case 'txn.geo_is_home': {
      if (!GEO_MONEY_OUT.has(event.type)) return null;
      const geo = raw.geo;
      const home = getPath(raw, 'customer.home_geo');
      if (typeof geo !== 'string' || typeof home !== 'string') return null;
      return geo === home;
    }

    case 'txn.amount_pct_of_monthly_avg': {
      if (!isMoneyOut) return null;
      const amount = raw.amount;
      const avg = getPath(raw, 'customer.avg_monthly_out');
      if (!isJsonInteger(amount) || !isJsonInteger(avg)) return null;
      const avgBig = toBigInt(avg);
      const denom = avgBig > 1n ? avgBig : 1n;
      return narrow((toBigInt(amount) * 100n) / denom);
    }

    case 'counterparty.is_new': {
      if (event.type !== TRANSFER) return null;
      const cp = raw.counterparty;
      if (typeof cp !== 'object' || cp === null || Array.isArray(cp)) return null;
      const firstSeen = (cp as Record<string, unknown>).first_seen;
      return firstSeen === null || firstSeen === undefined;
    }

    case 'counterparty.first_seen_days': {
      if (event.type !== TRANSFER) return null;
      const firstSeen = getPath(raw, 'counterparty.first_seen');
      if (typeof firstSeen !== 'string') return null;
      try {
        return dhakaDayNumber(event.ts) - parseDateToDayNumber(firstSeen);
      } catch {
        return null;
      }
    }

    case 'counterparty.confirmed_fraud': {
      if (event.type !== TRANSFER) return null;
      const payee = getPath(raw, 'counterparty.account_id');
      if (typeof payee !== 'string') return null;
      return ctx.fraudPayees.has(payee);
    }

    case 'counterparty.mins_since_beneficiary_add': {
      if (event.type !== TRANSFER) return null;
      const payee = getPath(raw, 'counterparty.account_id');
      const customerId = getPath(raw, 'customer.id');
      if (typeof payee !== 'string' || typeof customerId !== 'string') return null;

      let latest: NwEvent | null = null;
      for (const past of ctx.history) {
        if (past.type !== BENEFICIARY_ADD) continue;
        if (getPath(past.raw, 'customer.id') !== customerId) continue;
        if (getPath(past.raw, 'beneficiary.account_id') !== payee) continue;
        latest = past;
      }
      if (!latest) return null;
      return minutesBetween(latest.ts, event.ts);
    }

    default:
      return null;
  }
}

/**
 * Memoising fact resolver for one event evaluation.
 * Computes each requested keyword at most once and never mutates `ctx`.
 */
export class FactResolver {
  private readonly cache = new Map<string, unknown>();

  constructor(
    private readonly event: NwEvent,
    private readonly ctx: FactContext,
  ) {}

  lookup(keyword: string): unknown {
    if (this.cache.has(keyword)) return this.cache.get(keyword);
    const value = this.compute(keyword);
    this.cache.set(keyword, value);
    return value;
  }

  private compute(keyword: string): unknown {
    if (typeof keyword !== 'string') return null;

    if (keyword.startsWith('event.')) {
      // Only published event.* paths that belong to this event.type resolve; unknown extra
      // fields (e.g. merchant.category or card_id on a TRANSFER) and event.ts/seq/received_at -> null.
      if (!EVENT_FIELD_KEYWORDS.has(keyword)) return null;
      return getScopedField(this.event, keyword.slice('event.'.length));
    }

    const featureSpec = FEATURE_REGISTRY.get(keyword);
    if (featureSpec) {
      return computeFeature(featureSpec, this.event, this.ctx.history);
    }

    if (BUILTIN_FACT_KEYWORDS.has(keyword)) {
      return computeBuiltin(keyword, this.event, this.ctx);
    }

    // Decoy / undefined keyword: reads as missing (null) and is never echoed in `facts`.
    return null;
  }

  /** Build the response `facts` object for all reportable keywords read by enabled rules. */
  factsObject(keywords: readonly string[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const kw of keywords) {
      if (REPORTABLE_KEYWORDS.has(kw)) {
        const val = this.lookup(kw);
        out[kw] = val === undefined ? null : val;
      }
    }
    return out;
  }
}
