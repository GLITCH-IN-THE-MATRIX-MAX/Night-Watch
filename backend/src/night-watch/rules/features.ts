import { isJsonInteger, narrow, toBigInt } from '../domain/json.js';
import type { NwEvent } from '../domain/models.js';
import { minutesBetween } from '../domain/time.js';
import { readEventField, type FeatureSpec } from './keywords.js';

function keyIdentity(value: unknown): unknown {
  return isJsonInteger(value) ? toBigInt(value) : value;
}

function matches(spec: FeatureSpec, event: NwEvent, key: unknown): boolean {
  if (
    !spec.eventTypes.includes(event.type) ||
    keyIdentity(readEventField(event, spec.groupKey)) !== key
  ) {
    return false;
  }

  switch (spec.filter) {
    case 'failed login':
      return readEventField(event, 'success') === false;
    case 'successful login':
      return readEventField(event, 'success') === true;
    case 'first_seen missing or null':
      return readEventField(event, 'counterparty.first_seen') == null;
    case 'amount ≥ 10000':
    case 'amount ≤ 100': {
      const amount = readEventField(event, 'amount');
      if (!isJsonInteger(amount)) return false;
      return spec.filter === 'amount ≥ 10000'
        ? toBigInt(amount) >= 10000n
        : toBigInt(amount) <= 100n;
    }
    case undefined:
      return true;
  }
}

/** Newest first so latest-value features can stop at the first match. */
function* matchingEvents(
  spec: FeatureSpec,
  event: NwEvent,
  history: readonly NwEvent[],
  key: unknown,
): Iterable<NwEvent> {
  if (spec.includeCurrent && matches(spec, event, key)) yield event;

  const cutoff =
    spec.windowMinutes === null
      ? -Infinity
      : event.ts - spec.windowMinutes * 60;
  for (let index = history.length - 1; index >= 0; index--) {
    const previous = history[index];
    if (previous.ts < cutoff) break; // Session history is in seq order, with increasing ts.
    if (previous.ts <= event.ts && matches(spec, previous, key)) yield previous;
  }
}

export function computeFeature(
  spec: FeatureSpec,
  event: NwEvent,
  history: readonly NwEvent[],
): unknown {
  const key = keyIdentity(readEventField(event, spec.groupKey));
  if (key == null) return null;

  const candidates = matchingEvents(spec, event, history, key);
  switch (spec.aggregate) {
    case 'count': {
      let count: number = spec.empty;
      for (const _ of candidates) count++;
      return count;
    }
    case 'sum amount': {
      let sum = BigInt(spec.empty);
      for (const candidate of candidates) {
        const amount = readEventField(candidate, 'amount');
        if (isJsonInteger(amount)) sum += toBigInt(amount);
      }
      return narrow(sum);
    }
    case 'max amount': {
      let max: bigint | null = spec.empty;
      for (const candidate of candidates) {
        const amount = readEventField(candidate, 'amount');
        if (!isJsonInteger(amount)) continue;
        const integer = toBigInt(amount);
        if (max === null || integer > max) max = integer;
      }
      return max === null ? null : narrow(max);
    }
    case 'distinct': {
      const distinct = new Set<unknown>();
      for (const candidate of candidates) {
        const value = readEventField(candidate, spec.valuePath);
        if (value != null) distinct.add(keyIdentity(value));
      }
      return distinct.size;
    }
    case 'latest':
      for (const candidate of candidates) {
        return readEventField(candidate, spec.valuePath) ?? null;
      }
      return spec.empty;
    case 'minutes since':
      for (const candidate of candidates) {
        return minutesBetween(candidate.ts, event.ts);
      }
      return spec.empty;
  }
}
