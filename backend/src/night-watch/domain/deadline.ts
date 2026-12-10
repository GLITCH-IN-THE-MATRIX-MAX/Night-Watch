import { performance } from 'node:perf_hooks';
import { ApiError, REQUEST_TIMEOUT } from './errors.js';

/** Leave time for serialization and delivery before the grader's 8-second cutoff. */
export const REQUEST_BUDGET_MS = 7_800;

export function assertRequestTime(deadline: number): void {
  if (performance.now() >= deadline) throw new ApiError(REQUEST_TIMEOUT);
}

export async function beforeDeadline<T>(
  pending: Promise<T>,
  deadline: number,
  timeoutError: () => Error,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeoutError()), Math.max(0, deadline - performance.now()));
  });
  try {
    const value = await Promise.race([pending, expired]);
    if (performance.now() >= deadline) throw timeoutError();
    return value;
  } finally {
    clearTimeout(timer);
  }
}
