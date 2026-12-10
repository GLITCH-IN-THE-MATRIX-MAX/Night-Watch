import type { FactContext } from '../contracts.js';
import { isJsonInteger, narrow, toBigInt } from '../domain/json.js';
import {
  BENEFICIARY_ADD,
  MFS_CASHOUT,
  OUT4,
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
  FEATURES,
  isBuiltInFact,
  isReportable,
  readEventField,
  type BuiltInFact,
} from './keywords.js';

function minutesSinceBeneficiaryAdd(
  event: NwEvent,
  ctx: FactContext,
): number | null {
  const payee = readEventField(event, 'counterparty.account_id');
  const customer = readEventField(event, 'customer.id');
  if (typeof payee !== 'string' || typeof customer !== 'string') return null;
  for (let index = ctx.history.length - 1; index >= 0; index--) {
    const previous = ctx.history[index];
    if (
      previous.type === BENEFICIARY_ADD &&
      readEventField(previous, 'customer.id') === customer &&
      readEventField(previous, 'beneficiary.account_id') === payee
    ) {
      return minutesBetween(previous.ts, event.ts);
    }
  }
  return null;
}

function computeBuiltIn(
  keyword: BuiltInFact,
  event: NwEvent,
  ctx: FactContext,
): unknown {
  switch (keyword) {
    case 'account.balance':
      return OUT4.has(event.type) && ctx.balanceBefore !== null
        ? narrow(ctx.balanceBefore)
        : null;
    case 'txn.hour':
      return OUT4.has(event.type) ? dhakaHour(event.ts) : null;
    case 'txn.geo_is_home': {
      if (event.type !== TRANSFER && event.type !== MFS_CASHOUT) return null;
      const geo = readEventField(event, 'geo');
      const home = readEventField(event, 'customer.home_geo');
      return typeof geo === 'string' && typeof home === 'string'
        ? geo === home
        : null;
    }
    case 'txn.amount_pct_of_monthly_avg': {
      if (!OUT4.has(event.type)) return null;
      const amount = readEventField(event, 'amount');
      const avg = readEventField(event, 'customer.avg_monthly_out');
      if (!isJsonInteger(amount) || !isJsonInteger(avg)) return null;
      return narrow(
        (toBigInt(amount) * 100n) / (toBigInt(avg) > 0n ? toBigInt(avg) : 1n),
      );
    }
    case 'counterparty.is_new': {
      if (event.type !== TRANSFER) return null;
      const firstSeen = readEventField(event, 'counterparty.first_seen');
      return firstSeen === undefined ? null : firstSeen === null;
    }
    case 'counterparty.first_seen_days': {
      if (event.type !== TRANSFER) return null;
      const firstSeen = readEventField(event, 'counterparty.first_seen');
      return typeof firstSeen === 'string'
        ? dhakaDayNumber(event.ts) - parseDateToDayNumber(firstSeen)
        : null;
    }
    case 'counterparty.confirmed_fraud': {
      if (event.type !== TRANSFER) return null;
      const payee = readEventField(event, 'counterparty.account_id');
      return typeof payee === 'string' ? ctx.fraudPayees.has(payee) : null;
    }
    case 'counterparty.mins_since_beneficiary_add':
      return event.type === TRANSFER
        ? minutesSinceBeneficiaryAdd(event, ctx)
        : null;
  }
}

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

  factsObject(keywords: readonly string[]): Record<string, unknown> {
    return Object.fromEntries(
      keywords
        .filter(isReportable)
        .map((keyword) => [keyword, this.lookup(keyword)]),
    );
  }

  private compute(keyword: string): unknown {
    if (keyword.startsWith('event.'))
      return readEventField(this.event, keyword.slice(6)) ?? null;
    if (isBuiltInFact(keyword))
      return computeBuiltIn(keyword, this.event, this.ctx);
    const feature = FEATURES.get(keyword);
    return feature
      ? computeFeature(feature, this.event, this.ctx.history)
      : null;
  }
}
