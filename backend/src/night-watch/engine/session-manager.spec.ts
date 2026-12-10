import { describe, expect, it, vi } from 'vitest';

import { StubRulesEngine } from '../contracts.js';
import { CompilationFailedError } from '../domain/errors.js';
import { validateEvent } from '../validation/validator.js';
import { SessionManager } from './session-manager.js';

const start = {
  type: 'SESSION_START',
  session_id: 'S-concurrent',
  seq: 1,
  ts: '2026-12-10T21:00:00+06:00',
  received_at: '2026-12-10T21:00:00+06:00',
  config: {
    night_start: '2026-12-10T21:00:00+06:00',
    night_end: '2026-12-11T04:00:00+06:00',
    gap_timeout_ms: 1500,
    hold_capacity_per_hour: 3,
    accounts: [],
    rules: { version: 'R1', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] },
  },
};

describe('concurrent SESSION_START', () => {
  it.each([200, 422])('shares the first compilation and caches the %i response', async (status) => {
    const rules = new StubRulesEngine();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const compile = vi.spyOn(rules, 'compileRuleset').mockImplementation(async (shell) => {
      await gate;
      if (status === 422) throw new CompilationFailedError();
      return rules.emptyRuleset(shell);
    });
    const manager = new SessionManager(rules);
    const original = manager.handle(validateEvent(start));
    const retry = validateEvent({ ...start, received_at: '2026-12-10T21:00:01+06:00' });
    const duplicate = manager.handle(retry);
    const conflicting = validateEvent({
      ...start,
      config: { ...start.config, hold_capacity_per_hour: 5 },
    });

    try {
      await expect(manager.handle(conflicting)).rejects.toMatchObject({
        status: 409,
        code: 'PAYLOAD_MISMATCH',
      });
    } finally {
      release();
    }

    const [first, replay] = await Promise.all([original, duplicate]);
    expect(first.status).toBe(status);
    expect(replay).toEqual(first);
    expect(await manager.handle(retry)).toEqual(first);
    expect(compile).toHaveBeenCalledTimes(1);
    expect(manager.get(start.session_id)?.history).toHaveLength(1);
    manager.disposeAll();
  });
});
