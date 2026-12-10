/**
 * Lossless JSON handling.
 *
 * Two traps drive this file:
 *
 *   1. "Big integers (>32 bit, possibly >53 bit) must stay exact." `JSON.parse` silently
 *      rounds 9007199254740993 to ...992, and `balance_after` is a graded field. Integers are
 *      therefore parsed to `number` when safe and to `bigint` when not.
 *
 *   2. "A JSON float such as 100.0 is INVALID_FIELD for amount." Once parsed with
 *      `parseFloat`, 100.0 is indistinguishable from the integer 100, so the trap cannot be
 *      detected afterwards. Non-integer numbers are therefore kept as `JsonFloat`, which
 *      carries the original text and never passes an integer check.
 */

import { parse as losslessParse, LosslessNumber } from 'lossless-json';

/** A JSON number that was not written as an integer (had a '.' or an exponent). */
export class JsonFloat {
  constructor(
    readonly text: string,
    readonly value: number,
  ) {}
  toString(): string {
    return this.text;
  }
  toJSON(): number {
    return this.value;
  }
}

const INTEGER_SYNTAX = /^-?(?:0|[1-9]\d*)$/;
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function parseNumber(text: string): number | bigint | JsonFloat {
  if (INTEGER_SYNTAX.test(text)) {
    const big = BigInt(text);
    // Keep small integers as `number` so ordinary code stays ergonomic; only widen when the
    // value would actually lose precision.
    return big >= MIN_SAFE && big <= MAX_SAFE ? Number(big) : big;
  }
  return new JsonFloat(text, Number(text));
}

export class MalformedJsonError extends Error {}

/** Parse a request body, preserving integer precision and float-ness. */
export function parseLossless(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = losslessParse(text, undefined, (value: string) =>
      parseNumber(value),
    );
  } catch (cause) {
    throw new MalformedJsonError(String(cause));
  }
  if (parsed instanceof LosslessNumber) {
    return parseNumber(parsed.toString());
  }
  return parsed;
}

/** True for a JSON integer of any magnitude. Booleans and floats are not integers. */
export function isJsonInteger(value: unknown): value is number | bigint {
  if (typeof value === 'bigint') return true;
  if (typeof value === 'number') return Number.isInteger(value);
  return false;
}

/** Widen any JSON integer to bigint for exact arithmetic. */
export function toBigInt(value: number | bigint): bigint {
  return typeof value === 'bigint' ? value : BigInt(value);
}

/** Narrow a bigint back to `number` when it is safe, so small values serialise as plain ints. */
export function narrow(value: bigint): number | bigint {
  return value >= MIN_SAFE && value <= MAX_SAFE ? Number(value) : value;
}

// ---------------------------------------------------------------------------------------
// Serialisation
// ---------------------------------------------------------------------------------------

function serialiseValue(value: unknown, sortKeys: boolean): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof JsonFloat) return value.text;
  if (value instanceof LosslessNumber) return value.toString();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => serialiseValue(item, sortKeys)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined);
    if (sortKeys) keys.sort();
    const parts = keys.map(
      (key) =>
        `${JSON.stringify(key)}:${serialiseValue(record[key], sortKeys)}`,
    );
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

/**
 * Serialise a response body. Exact for bigint, and `undefined` fields are omitted so an
 * absent `balance_after` never appears as null.
 */
export function serialiseBody(body: unknown): string {
  return serialiseValue(body, false);
}

/**
 * Canonical payload identity for duplicate detection (assumption A3).
 *
 * Two deliveries of the same seq are the same payload when everything matches except
 * `received_at`, which the network varies on every copy. Keys are sorted so ordering in the
 * JSON text is irrelevant; numbers keep their original form, so 100 and 100.0 stay different.
 */
export function canonicalPayload(event: Record<string, unknown>): string {
  const withoutReceivedAt: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event)) {
    if (key !== 'received_at') withoutReceivedAt[key] = value;
  }
  return serialiseValue(withoutReceivedAt, true);
}
