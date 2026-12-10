/**
 * Strict timestamp handling. Every timestamp in this contest is Dhaka time, UTC+06:00.
 *
 * `received_at` is parsed only to validate its shape; it is never used for ordering, rules,
 * windows or any pipeline step.
 */

/** `YYYY-MM-DDTHH:MM:SS+06:00`, whole seconds, no other offset accepted. */
const TS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+06:00$/;
/** `YYYY-MM-DD`, used by `counterparty.first_seen`. */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const DHAKA_OFFSET_SECONDS = 6 * 3600;

export class BadTimestampError extends Error {}

/**
 * Parse a contest timestamp into epoch seconds.
 *
 * The regex alone is not enough: it accepts 2026-02-30, so the parsed date is read back and
 * compared against the input to reject impossible calendar dates.
 */
export function parseTs(value: unknown): number {
  if (typeof value !== 'string' || !TS_PATTERN.test(value)) {
    throw new BadTimestampError(String(value));
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  const second = Number(value.slice(17, 19));

  if (month < 1 || month > 12 || day < 1 || day > 31)
    throw new BadTimestampError(value);
  if (hour > 23 || minute > 59 || second > 59)
    throw new BadTimestampError(value);

  const utcMillis = Date.UTC(year, month - 1, day, hour, minute, second);
  if (Number.isNaN(utcMillis)) throw new BadTimestampError(value);

  // Reject rolled-over dates such as 2026-02-30 -> 2026-03-02.
  const check = new Date(utcMillis);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new BadTimestampError(value);
  }

  return Math.floor(utcMillis / 1000) - DHAKA_OFFSET_SECONDS;
}

export function isValidTs(value: unknown): boolean {
  try {
    parseTs(value);
    return true;
  } catch {
    return false;
  }
}

/** Parse `YYYY-MM-DD` into a day number (days since epoch) in the Dhaka calendar. */
export function parseDateToDayNumber(value: unknown): number {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    throw new BadTimestampError(String(value));
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > 31)
    throw new BadTimestampError(value);

  const utcMillis = Date.UTC(year, month - 1, day);
  const check = new Date(utcMillis);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new BadTimestampError(value);
  }
  return Math.floor(utcMillis / 86_400_000);
}

export function isValidDate(value: unknown): boolean {
  try {
    parseDateToDayNumber(value);
    return true;
  } catch {
    return false;
  }
}

/** Dhaka wall-clock parts for an epoch second. */
function dhakaParts(epochSeconds: number): Date {
  return new Date((epochSeconds + DHAKA_OFFSET_SECONDS) * 1000);
}

/** Hour shown by a clock in Dhaka, 0-23. */
export function dhakaHour(epochSeconds: number): number {
  return dhakaParts(epochSeconds).getUTCHours();
}

/** Calendar day number in Dhaka, for `counterparty.first_seen_days`. */
export function dhakaDayNumber(epochSeconds: number): number {
  return Math.floor((epochSeconds + DHAKA_OFFSET_SECONDS) / 86_400);
}

/**
 * Hold-capacity bucket: the event's ts truncated to the hour on the Dhaka clock.
 * Nights cross midnight, so the bucket carries the date as well as the hour.
 */
export function hourKey(epochSeconds: number): string {
  const d = dhakaParts(epochSeconds);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hour = String(d.getUTCHours()).padStart(2, '0');
  return `${year}-${month}-${day}T${hour}`;
}

/** Whole minutes, rounded down, between two epoch seconds. */
export function minutesBetween(earlier: number, later: number): number {
  return Math.floor((later - earlier) / 60);
}
