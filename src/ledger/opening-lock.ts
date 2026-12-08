import type { RowDataPacket } from "mysql2/promise";
import { backoffMs, getConnection, isDeadlockOrLockTimeout, sleep, toSafeNumber, type Pool } from "../db.js";
import type { IsolationLevel } from "../config.js";
import {
  assertBalanceComputable,
  BalanceLimitError,
  GenesisMissingError,
  InsufficientFundsError,
  LockContentionError,
  type ApplyResult,
  type BalanceResult,
  type LedgerEntry,
  type LedgerStrategy,
  type TxnType,
} from "./types.js";

export interface OpeningLockOptions {
  maxRetries?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  enableTiming?: boolean;
  /** Test hook: runs after INSERT, before COMMIT, inside the transaction. */
  afterInsert?: () => Promise<void> | void;
}

/**
 * Pattern A (pessimistic): serialize writers on the fixed genesis row.
 *
 * 1. Lock the opening row: SELECT ... WHERE entry_type='opening' ORDER BY id ASC LIMIT 1 FOR UPDATE
 *    (never a hardcoded id; backed by idx_opening_entry_type_id). Every writer queues
 *    on this non-moving row BEFORE reading any balance, so the head read in step 2
 *    always sees the latest committed head. Locking the moving latest row instead
 *    would either return a stale balance (READ COMMITTED) or deadlock on gap locks
 *    (REPEATABLE READ) — see tests/locking-proofs.test.ts.
 * 2. Plain consistent read of the latest head (first consistent read in the tx, and
 *    the gate guarantees no other writer can insert meanwhile).
 * 3. INSERT the new entry carrying balance_after_cents. COMMIT releases the gate.
 */
export class OpeningLockStrategy implements LedgerStrategy {
  readonly name = "opening_lock";
  private readonly maxRetries: number;
  private readonly backoffBaseMs: number;
  private readonly backoffCapMs: number;
  private readonly enableTiming: boolean;

  constructor(
    private readonly pool: Pool,
    private readonly isolationLevel: IsolationLevel,
    private readonly options: OpeningLockOptions = {},
  ) {
    this.maxRetries = options.maxRetries ?? 5;
    this.backoffBaseMs = options.backoffBaseMs ?? 10;
    this.backoffCapMs = options.backoffCapMs ?? 200;
    this.enableTiming = options.enableTiming ?? false;
  }

  async apply(type: TxnType, amountCents: number): Promise<ApplyResult> {
    const timing: Record<string, number> = {};
    const add = (key: string, ms: number) => {
      if (this.enableTiming) timing[key] = (timing[key] ?? 0) + ms;
    };
    const totalStart = performance.now();

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let shouldRetry = false;
      const acquireStart = performance.now();
      const conn = await getConnection(this.pool, this.isolationLevel);
      add("pool_acquire", performance.now() - acquireStart);
      try {
        await conn.query("START TRANSACTION");

        let t = performance.now();
        const [gateRows] = await conn.query<RowDataPacket[]>(
          "SELECT id FROM ledger_opening WHERE entry_type = 'opening' ORDER BY id ASC LIMIT 1 FOR UPDATE",
        );
        add("lock_wait", performance.now() - t);
        if (gateRows.length === 0) throw new GenesisMissingError("no opening row in ledger_opening");

        t = performance.now();
        const [headRows] = await conn.query<RowDataPacket[]>(
          "SELECT id, balance_after_cents FROM ledger_opening ORDER BY id DESC LIMIT 1",
        );
        add("read_head", performance.now() - t);
        if (headRows.length === 0) throw new GenesisMissingError("ledger_opening is empty");
        const currentBalance = toSafeNumber(headRows[0].balance_after_cents, "balance_after_cents");

        let nextBalance: number;
        if (type === "credit") {
          nextBalance = currentBalance + amountCents;
        } else {
          if (currentBalance < amountCents) throw new InsufficientFundsError();
          nextBalance = currentBalance - amountCents;
        }
        assertBalanceComputable(nextBalance);

        t = performance.now();
        const [insertResult] = await conn.query(
          "INSERT INTO ledger_opening (entry_type, amount_cents, balance_after_cents) VALUES (?, ?, ?)",
          [type, amountCents, nextBalance],
        );
        add("insert", performance.now() - t);
        const newId = toSafeNumber((insertResult as { insertId: number }).insertId, "insertId");

        if (this.options.afterInsert) await this.options.afterInsert();

        t = performance.now();
        await conn.query("COMMIT");
        add("commit", performance.now() - t);

        const result: ApplyResult = {
          id: newId,
          entry_type: type,
          amount_cents: amountCents,
          balance_after_cents: nextBalance,
          retries: attempt,
        };
        if (this.enableTiming) {
          timing.total = performance.now() - totalStart;
          result.timing_ms = timing;
        }
        return result;
      } catch (err) {
        // Roll back before releasing; the connection must never return to the pool mid-tx.
        try {
          await conn.query("ROLLBACK");
        } catch {
          /* connection may already be dead; destroy on release via pool handling */
        }
        if (
          isDeadlockOrLockTimeout(err) &&
          !(err instanceof GenesisMissingError) &&
          !(err instanceof InsufficientFundsError) &&
          !(err instanceof BalanceLimitError)
        ) {
          if (attempt < this.maxRetries) {
            shouldRetry = true;
          } else {
            throw new LockContentionError("LOCK_CONTENTION_TIMEOUT", "Lock contention retries exhausted");
          }
        } else {
          throw err;
        }
      } finally {
        conn.release();
      }
      // Connection already released above: safe to sleep without holding a pool slot.
      if (shouldRetry) await sleep(backoffMs(attempt, this.backoffBaseMs, this.backoffCapMs));
    }
    // Unreachable: loop either returns or throws.
    throw new LockContentionError("LOCK_CONTENTION_TIMEOUT", "Lock contention retries exhausted");
  }

  async getBalance(): Promise<BalanceResult> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      "SELECT id, balance_after_cents FROM ledger_opening ORDER BY id DESC LIMIT 1",
    );
    if (rows.length === 0) throw new GenesisMissingError("ledger_opening is empty");
    return {
      id: toSafeNumber(rows[0].id, "id"),
      balance_after_cents: toSafeNumber(rows[0].balance_after_cents, "balance_after_cents"),
    };
  }

  async list(limit: number, offset: number): Promise<LedgerEntry[]> {
    // limit/offset are validated integers from the route layer before interpolation.
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, entry_type, amount_cents, balance_after_cents, created_at FROM ledger_opening ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`,
    );
    return rows.map((r) => ({
      id: toSafeNumber(r.id, "id"),
      entry_type: r.entry_type,
      amount_cents: toSafeNumber(r.amount_cents, "amount_cents"),
      balance_after_cents: toSafeNumber(r.balance_after_cents, "balance_after_cents"),
      created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    }));
  }

  async verifyGenesis(): Promise<void> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS n FROM ledger_opening WHERE entry_type = 'opening'",
    );
    const n = toSafeNumber(rows[0].n, "opening count");
    if (n !== 1) throw new GenesisMissingError(`expected exactly 1 opening row, found ${n}`);
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }
}
