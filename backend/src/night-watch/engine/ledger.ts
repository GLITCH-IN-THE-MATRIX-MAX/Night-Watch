/**
 * The night's money: balances, hold reservations, freezes, hourly analyst capacity and
 * confirmed-fraud payees (docs/SPEC_REFERENCE.md section 7).
 *
 * Available balance = opening + credits - approved debits - open hold reservations. It is
 * kept directly rather than recomputed: a HOLD subtracts at hold time, a FRAUD verdict adds
 * it back, a LEGIT verdict just closes the hold. All arithmetic is bigint, because
 * `balance_after` is graded and amounts may exceed 2^53.
 *
 * Every field here belongs to exactly one session. Nothing is shared between sessions.
 */

import { toBigInt } from '../domain/json.js';
import {
  type Account,
  type EventType,
  type Hold,
  MONEY_OUT,
  type NwEvent,
  TRANSFER,
} from '../domain/models.js';
import { hourKey } from '../domain/time.js';

export class Ledger {
  private readonly accounts = new Map<string, Account>();
  private readonly frozen = new Set<string>();
  /** Open and resolved holds, keyed by the seq of the event that created them. */
  private readonly holds = new Map<number, Hold>();
  /** Final HOLDs taken per Dhaka clock hour. Never decremented. */
  private readonly holdsPerHour = new Map<string, number>();
  private readonly fraudPayees = new Set<string>();

  constructor(
    accounts: readonly { accountId: string; customerId: string; balance: bigint }[],
    readonly holdCapacityPerHour: number,
  ) {
    for (const account of accounts) {
      this.accounts.set(account.accountId, {
        accountId: account.accountId,
        customerId: account.customerId,
        openingBalance: account.balance,
        available: account.balance,
      });
    }
  }

  // -------------------------------------------------------------------------------------
  // Accounts
  // -------------------------------------------------------------------------------------

  knownAccounts(): ReadonlySet<string> {
    return new Set(this.accounts.keys());
  }

  has(accountId: string): boolean {
    return this.accounts.has(accountId);
  }

  available(accountId: string): bigint {
    return this.accounts.get(accountId)?.available ?? 0n;
  }

  credit(accountId: string, amount: bigint): void {
    const account = this.accounts.get(accountId);
    if (account) account.available += amount;
  }

  debit(accountId: string, amount: bigint): void {
    const account = this.accounts.get(accountId);
    if (account) account.available -= amount;
  }

  // -------------------------------------------------------------------------------------
  // Freezes -- permanent for the night, and they only block money going out
  // -------------------------------------------------------------------------------------

  isFrozen(accountId: string): boolean {
    return this.frozen.has(accountId);
  }

  freeze(accountId: string): void {
    this.frozen.add(accountId);
  }

  // -------------------------------------------------------------------------------------
  // Hold capacity -- per Dhaka clock hour of the held event's ts
  // -------------------------------------------------------------------------------------

  holdsUsedIn(hour: string): number {
    return this.holdsPerHour.get(hour) ?? 0;
  }

  /** True when this hour's analyst capacity is already spent. */
  capacityExhaustedAt(eventTs: number): boolean {
    return this.holdsUsedIn(hourKey(eventTs)) >= this.holdCapacityPerHour;
  }

  /** Only a final HOLD consumes capacity, and it never comes back during that hour. */
  consumeCapacityAt(eventTs: number): void {
    const key = hourKey(eventTs);
    this.holdsPerHour.set(key, this.holdsUsedIn(key) + 1);
  }

  // -------------------------------------------------------------------------------------
  // Holds
  // -------------------------------------------------------------------------------------

  /** Reserve funds for a HOLD: the money leaves `available` immediately. */
  reserve(params: {
    seq: number;
    accountId: string;
    amount: bigint;
    eventType: EventType;
    rail: string | null;
    counterpartyAccountId: string | null;
  }): void {
    this.holds.set(params.seq, { ...params, open: true });
    this.debit(params.accountId, params.amount);
  }

  getHold(seq: number): Hold | undefined {
    return this.holds.get(seq);
  }

  // -------------------------------------------------------------------------------------
  // Confirmed-fraud payees
  // -------------------------------------------------------------------------------------

  confirmedFraudPayees(): ReadonlySet<string> {
    return this.fraudPayees;
  }

  markFraudPayee(accountId: string): void {
    this.fraudPayees.add(accountId);
  }

  // -------------------------------------------------------------------------------------
  // Analyst verdicts
  // -------------------------------------------------------------------------------------

  /**
   * Apply an analyst verdict about an earlier event.
   *
   * Money moves only when the referenced event was a money-out whose stored decision was
   * HOLD and whose hold is still open:
   *   FRAUD  releases the reservation back to the sender;
   *   LEGIT  captures it (the sender was already debited) and, on an INTERNAL transfer,
   *          finally credits the receiver.
   *
   * Separately, a FRAUD verdict on any *processed* TRANSFER marks its payee as a confirmed
   * fraudster for the rest of the night, whatever decision that transfer got.
   *
   * Every other case -- not a hold, already resolved, never processed, given up, a future
   * seq, or not a money event -- has no money effect.
   */
  applyVerdict(referenced: NwEvent | undefined, verdict: 'FRAUD' | 'LEGIT'): void {
    if (!referenced) return;

    const hold = this.holds.get(referenced.seq);
    if (hold && hold.open && MONEY_OUT.has(referenced.type)) {
      hold.open = false;
      if (verdict === 'FRAUD') {
        this.credit(hold.accountId, hold.amount);
      } else if (hold.eventType === TRANSFER && hold.rail === 'INTERNAL') {
        if (hold.counterpartyAccountId) this.credit(hold.counterpartyAccountId, hold.amount);
      }
    }

    if (verdict === 'FRAUD' && referenced.type === TRANSFER) {
      const counterparty = referenced.raw.counterparty as Record<string, unknown> | undefined;
      const payee = counterparty?.account_id;
      if (typeof payee === 'string') this.markFraudPayee(payee);
    }
  }

  // -------------------------------------------------------------------------------------
  // Applying a money decision
  // -------------------------------------------------------------------------------------

  /** Credit an incoming payment. Always applied, even into a frozen account. */
  creditIncoming(accountId: string, amount: bigint): void {
    this.credit(accountId, amount);
  }

  /**
   * Debit an approved money-out. An approved INTERNAL transfer credits the receiving
   * account immediately, even when that receiver is frozen.
   */
  applyApproval(event: NwEvent, amount: bigint): void {
    const accountId = event.raw.account_id as string;
    this.debit(accountId, amount);
    if (event.type === TRANSFER && event.raw.rail === 'INTERNAL') {
      const counterparty = event.raw.counterparty as Record<string, unknown> | undefined;
      const receiver = counterparty?.account_id;
      if (typeof receiver === 'string') this.credit(receiver, amount);
    }
  }
}

/** Read `config.accounts` into the shape the ledger wants, widening balances to bigint. */
export function accountsFromConfig(
  config: Record<string, unknown>,
): { accountId: string; customerId: string; balance: bigint }[] {
  const raw = Array.isArray(config.accounts) ? config.accounts : [];
  return raw.map((entry) => {
    const account = entry as Record<string, unknown>;
    return {
      accountId: account.account_id as string,
      customerId: account.customer_id as string,
      balance: toBigInt(account.balance as number | bigint),
    };
  });
}
