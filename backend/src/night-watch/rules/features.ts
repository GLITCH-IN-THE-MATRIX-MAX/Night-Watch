/**
 * Generic data-driven computation engine for all 49 history features.
 *
 * See docs/SPEC_REFERENCE.md section 10.
 */

import { isJsonInteger, narrow, toBigInt } from '../domain/json.js';
import type { NwEvent } from '../domain/models.js';
import { minutesBetween } from '../domain/time.js';
import {
  getScopedField,
  type FeatureFilter,
  type FeatureSpec,
} from './keywords.js';

/**
 * Distinct counting treats values of different JSON types as different
 * (e.g. `1` !== `"1"` !== `true`), while `number` int and `bigint` int of equal value match.
 */
function distinctTag(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return `bool:${value}`;
  if (isJsonInteger(value)) return `int:${toBigInt(value).toString()}`;
  if (typeof value === 'number') return `float:${value}`;
  if (typeof value === 'string') return `str:${value}`;
  return `obj:${JSON.stringify(value)}`;
}

function sameKeyValue(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if (typeof a === 'boolean' || typeof b === 'boolean') return a === b;
  if (isJsonInteger(a) && isJsonInteger(b)) return toBigInt(a) === toBigInt(b);
  return typeof a === typeof b && a === b;
}

function passesFilter(event: NwEvent, filter?: FeatureFilter): boolean {
  if (!filter) return true;
  switch (filter) {
    case 'success_false':
      return getScopedField(event, 'success') === false;
    case 'success_true':
      return getScopedField(event, 'success') === true;
    case 'amount_ge_10000': {
      const amount = getScopedField(event, 'amount');
      return isJsonInteger(amount) && toBigInt(amount) >= 10_000n;
    }
    case 'amount_le_100': {
      const amount = getScopedField(event, 'amount');
      return isJsonInteger(amount) && toBigInt(amount) <= 100n;
    }
    case 'first_seen_null':
      return getScopedField(event, 'counterparty.first_seen') === null;
  }
}

function matchesEvent(
  spec: FeatureSpec,
  candidate: NwEvent,
  currentKeyVal: unknown,
): boolean {
  if (!spec.eventTypes.has(candidate.type)) return false;
  const candidateKey = getScopedField(candidate, spec.groupKey);
  if (candidateKey === null || !sameKeyValue(candidateKey, currentKeyVal)) return false;
  return passesFilter(candidate, spec.filter);
}

/**
 * Compute a single feature for `event` over `history` (already-processed events in seq order).
 *
 * Returns `null` whenever the current event lacks the feature's grouping key (NEVER 0).
 */
export function computeFeature(
  spec: FeatureSpec,
  event: NwEvent,
  history: readonly NwEvent[],
): unknown {
  const keyValue = getScopedField(event, spec.groupKey);
  if (keyValue === null) {
    // Missing grouping key on the current event -> feature is missing (null), never 0.
    return null;
  }

  const now = event.ts;
  const lowerBound = spec.windowMinutes !== null ? now - spec.windowMinutes * 60 : null;

  const candidates: NwEvent[] = [];
  for (const past of history) {
    if (lowerBound !== null && (past.ts < lowerBound || past.ts > now)) continue;
    if (matchesEvent(spec, past, keyValue)) {
      candidates.push(past);
    }
  }

  const includeCurrent = spec.includeCurrent && matchesEvent(spec, event, keyValue);

  switch (spec.agg) {
    case 'count':
      return candidates.length + (includeCurrent ? 1 : 0);

    case 'sum': {
      let total = 0n;
      for (const candidate of candidates) {
        const amount = getScopedField(candidate, 'amount');
        if (isJsonInteger(amount)) total += toBigInt(amount);
      }
      if (includeCurrent) {
        const amount = getScopedField(event, 'amount');
        if (isJsonInteger(amount)) total += toBigInt(amount);
      }
      return narrow(total);
    }

    case 'max': {
      let best: bigint | null = null;
      for (const candidate of candidates) {
        const amount = getScopedField(candidate, 'amount');
        if (isJsonInteger(amount)) {
          const big = toBigInt(amount);
          if (best === null || big > best) best = big;
        }
      }
      if (includeCurrent) {
        const amount = getScopedField(event, 'amount');
        if (isJsonInteger(amount)) {
          const big = toBigInt(amount);
          if (best === null || big > best) best = big;
        }
      }
      return best === null ? null : narrow(best);
    }

    case 'distinct': {
      const valuePath = spec.valuePath!;
      const seen = new Set<string>();
      for (const candidate of candidates) {
        const value = getScopedField(candidate, valuePath);
        if (value !== null) seen.add(distinctTag(value));
      }
      if (includeCurrent) {
        const value = getScopedField(event, valuePath);
        if (value !== null) seen.add(distinctTag(value));
      }
      return seen.size;
    }

    case 'latest': {
      // Take the single latest matching event; if it lacks the value, return null (never fall back).
      const latest = includeCurrent ? event : candidates[candidates.length - 1];
      if (!latest) return null;
      return getScopedField(latest, spec.valuePath!);
    }

    case 'mins_since': {
      const latest = includeCurrent ? event : candidates[candidates.length - 1];
      if (!latest) return null;
      return minutesBetween(latest.ts, now);
    }
  }
}
