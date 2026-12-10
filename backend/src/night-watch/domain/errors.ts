/** The exact error codes of the contest (docs/SPEC_REFERENCE.md section 4). */

export const MALFORMED_JSON = 'MALFORMED_JSON';
export const MISSING_FIELD = 'MISSING_FIELD';
export const INVALID_FIELD = 'INVALID_FIELD';
export const UNKNOWN_TYPE = 'UNKNOWN_TYPE';
export const UNKNOWN_SESSION = 'UNKNOWN_SESSION';
export const UNKNOWN_ACCOUNT = 'UNKNOWN_ACCOUNT';
export const PAYLOAD_MISMATCH = 'PAYLOAD_MISMATCH';
export const STALE_SEQ = 'STALE_SEQ';
export const COMPILATION_FAILED = 'COMPILATION_FAILED';
export const REQUEST_TIMEOUT = 'REQUEST_TIMEOUT';

export type ErrorCode =
  | typeof MALFORMED_JSON
  | typeof MISSING_FIELD
  | typeof INVALID_FIELD
  | typeof UNKNOWN_TYPE
  | typeof UNKNOWN_SESSION
  | typeof UNKNOWN_ACCOUNT
  | typeof PAYLOAD_MISMATCH
  | typeof STALE_SEQ
  | typeof COMPILATION_FAILED
  | typeof REQUEST_TIMEOUT;

export const STATUS_FOR_CODE: Readonly<Record<ErrorCode, number>> = {
  [MALFORMED_JSON]: 400,
  [MISSING_FIELD]: 400,
  [INVALID_FIELD]: 400,
  [UNKNOWN_TYPE]: 400,
  [UNKNOWN_SESSION]: 400,
  [UNKNOWN_ACCOUNT]: 400,
  [PAYLOAD_MISMATCH]: 409,
  [STALE_SEQ]: 409,
  [COMPILATION_FAILED]: 422,
  [REQUEST_TIMEOUT]: 504,
};

/** A rejection that maps straight onto an HTTP status and a `{"error": CODE}` body. */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode) {
    super(code);
    this.code = code;
    this.status = STATUS_FOR_CODE[code];
  }

  body(): { error: ErrorCode } {
    return { error: this.code };
  }
}

/**
 * A ruleset of a valid SESSION_START or RULES_UPDATE could not be compiled.
 *
 * This becomes a 422, which unlike a 400 *does* take the event's seq turn and is cached, so a
 * duplicate of that event replays the same 422 (Rule Language 1.8).
 */
export class CompilationFailedError extends Error {}
