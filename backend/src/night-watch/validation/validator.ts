/**
 * Request validation: exact codes in the exact order (docs/SPEC_REFERENCE.md section 4).
 *
 *   MALFORMED_JSON -> MISSING_FIELD -> INVALID_FIELD -> UNKNOWN_TYPE -> UNKNOWN_SESSION
 *   -> UNKNOWN_ACCOUNT -> PAYLOAD_MISMATCH / STALE_SEQ -> COMPILATION_FAILED
 *
 * Every invalid test event has exactly one problem, so the order only decides which of two
 * co-occurring defects wins. Presence is checked before types throughout, because the
 * official listing puts MISSING_FIELD ahead of INVALID_FIELD.
 *
 * A 400 changes no state, is not stored, and does not take its seq's turn.
 */

import {
  ApiError,
  INVALID_FIELD,
  MALFORMED_JSON,
  MISSING_FIELD,
  UNKNOWN_ACCOUNT,
  UNKNOWN_TYPE,
} from '../domain/errors.js';
import { isJsonInteger, JsonFloat } from '../domain/json.js';
import {
  EVENT_TYPE_SET,
  MONEY_EVENTS,
  TRANSFER,
  type EventType,
  type NwEvent,
} from '../domain/models.js';
import { isValidDate, isValidTs, parseTs } from '../domain/time.js';
import { ENVELOPE_KEYS, TYPE_SCHEMA, type FieldSpec } from './schema.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof JsonFloat)
  );
}

/** Integer at or above a floor, exact for values beyond 2^53. */
function meetsMinimum(value: number | bigint, minimum: number): boolean {
  return typeof value === 'bigint' ? value >= BigInt(minimum) : value >= minimum;
}

function typeOk(value: unknown, spec: FieldSpec): boolean {
  switch (spec.kind) {
    case 'str':
      return typeof value === 'string';
    case 'int':
      // Booleans are not integers, and a JSON float such as 100.0 is not an integer either.
      if (!isJsonInteger(value)) return false;
      return spec.minimum === undefined || meetsMinimum(value, spec.minimum);
    case 'bool':
      return typeof value === 'boolean';
    case 'enum':
      return typeof value === 'string' && spec.enum !== undefined && spec.enum.has(value);
    case 'ts':
      return isValidTs(value);
    case 'date':
      return isValidDate(value);
    case 'object':
    case 'ruleset':
      return isPlainObject(value);
    case 'array':
      return Array.isArray(value);
    default:
      return false;
  }
}

/** Pass one: every required key present and non-null, recursively. */
function checkPresence(obj: Record<string, unknown>, specs: readonly FieldSpec[]): void {
  for (const spec of specs) {
    if (!(spec.name in obj)) {
      if (spec.optionalKey) continue;
      throw new ApiError(MISSING_FIELD);
    }
    const value = obj[spec.name];
    if (value === null || value === undefined) {
      if (spec.nullable) continue;
      throw new ApiError(MISSING_FIELD);
    }
    if (spec.kind === 'object' && isPlainObject(value)) {
      checkPresence(value, spec.children ?? []);
    } else if (spec.kind === 'array' && Array.isArray(value)) {
      for (const element of value) {
        if (isPlainObject(element)) checkPresence(element, spec.children ?? []);
      }
    }
  }
}

/** Pass two: every present value has the right type and an acceptable value. */
function checkTypes(obj: Record<string, unknown>, specs: readonly FieldSpec[]): void {
  for (const spec of specs) {
    if (!(spec.name in obj)) continue;
    const value = obj[spec.name];
    // The presence pass already decided whether a null is allowed here.
    if (value === null || value === undefined) continue;

    if (!typeOk(value, spec)) throw new ApiError(INVALID_FIELD);

    if (spec.kind === 'object') {
      checkTypes(value as Record<string, unknown>, spec.children ?? []);
    } else if (spec.kind === 'array') {
      for (const element of value as unknown[]) {
        if (!isPlainObject(element)) throw new ApiError(INVALID_FIELD);
        checkPresence(element, spec.children ?? []);
        checkTypes(element, spec.children ?? []);
      }
    }
  }
}

/** The five envelope fields, then the event-type whitelist. */
export function validateEnvelope(body: Record<string, unknown>): void {
  for (const key of ENVELOPE_KEYS) {
    const value = body[key];
    if (!(key in body) || value === null || value === undefined) {
      throw new ApiError(MISSING_FIELD);
    }
  }

  if (typeof body.session_id !== 'string') throw new ApiError(INVALID_FIELD);
  if (!isJsonInteger(body.seq) || !meetsMinimum(body.seq, 1)) throw new ApiError(INVALID_FIELD);
  // A seq beyond 2^53 is not a plausible sequence number and cannot index our maps.
  if (typeof body.seq === 'bigint') throw new ApiError(INVALID_FIELD);
  if (typeof body.type !== 'string') throw new ApiError(INVALID_FIELD);
  if (!isValidTs(body.ts)) throw new ApiError(INVALID_FIELD);
  if (!isValidTs(body.received_at)) throw new ApiError(INVALID_FIELD);

  if (!EVENT_TYPE_SET.has(body.type)) throw new ApiError(UNKNOWN_TYPE);
}

/**
 * Full stateless validation. Throws ApiError; returns a validated event on success.
 *
 * Session existence and account existence need session state and are checked by the caller
 * afterwards, in that order.
 */
export function validateEvent(body: unknown): NwEvent {
  if (!isPlainObject(body)) throw new ApiError(MALFORMED_JSON);

  validateEnvelope(body);

  const type = body.type as EventType;
  const specs = TYPE_SCHEMA[type];
  checkPresence(body, specs);
  checkTypes(body, specs);

  return {
    raw: body,
    sessionId: body.session_id as string,
    seq: body.seq as number,
    type,
    ts: parseTs(body.ts),
  };
}

/**
 * UNKNOWN_ACCOUNT for money events, and for the receiver of an INTERNAL transfer.
 *
 * Checked after UNKNOWN_SESSION because it needs the session's configured accounts.
 */
export function validateAccounts(event: NwEvent, knownAccounts: ReadonlySet<string>): void {
  if (!MONEY_EVENTS.has(event.type)) return;

  const accountId = event.raw.account_id;
  if (typeof accountId !== 'string' || !knownAccounts.has(accountId)) {
    throw new ApiError(UNKNOWN_ACCOUNT);
  }

  if (event.type === TRANSFER && event.raw.rail === 'INTERNAL') {
    const counterparty = event.raw.counterparty as Record<string, unknown> | undefined;
    const receiver = counterparty?.account_id;
    if (typeof receiver !== 'string' || !knownAccounts.has(receiver)) {
      throw new ApiError(UNKNOWN_ACCOUNT);
    }
  }
}
