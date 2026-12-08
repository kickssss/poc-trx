import type { RowDataPacket } from "mysql2/promise";
import {
  backoffMs,
  getConnection,
  isDeadlockOrLockTimeout,
  isDupEntry,
  sleep,
  toSafeNumber,
  type Pool,
} from "../db.js";
import type { IsolationLevel } from "../config.js";
import {
  assertBalanceComputable,
  GenesisMissingError,
  InsufficientFundsError,
  LockContentionError,
  type ApplyResult,
  type BalanceResult,
  type LedgerEntry,
  type LedgerStrategy,
  type TxnType,
} from "./types.js";

export interface UniquePrevOptions {
  maxRetries?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  enableTiming?: boolean;
  explicitTx?: boolean;
}

/**
 * Pattern B (optimistic): no row locks. Read the head, then try to append with
 * prev_id = head.id. UNIQUE(prev_id) lets exactly one racer win per head;
 * losers get ER_DUP_ENTRY (1062), re-read the new head, and retry with jitter.
 *
 * Default mode is a single atomic autocommit INSERT per attempt (the true
 * single-table best case: 2 round trips, no BEGIN/COMMIT). With explicitTx the
 * SELECT+INSERT run inside BEGIN...COMMIT, and every retry rolls back and
 * starts a NEW transaction — under REPEATABLE READ a retry inside the same
 * transaction would re-read the stale snapshot and collide forever.
 *
 * Note: the pre-insert funds check uses the plain read, so a debit can return
 * a spurious 409 if a credit commits after the SELECT (documented semantics).
 * Overdraft is impossible: a debit computed from a stale higher balance
 * collides on prev_id and is re-checked against the fresh head on retry.
 */
export class UniquePrevStrategy implements LedgerStrategy {
  readonly name = "unique_prev";
  private readonly maxRetries: number;
  private readonly backoffBaseMs: number;
  private readonly backoffCapMs: number;
  private readonly enableTiming: boolean;
  private readonly explicitTx: boolean;

  constructor(
    private readonly pool: Pool,
    private readonly isolationLevel: IsolationLevel,
    private readonly options: UniquePrevOptions = {},
  ) {
    this.maxRetries = options.maxRetries ?? 40;
    this.backoffBaseMs = options.backoffBaseMs ?? 2;
    this.backoffCapMs = options.backoffCapMs ?? 50;
    this.enableTiming = options.enableTiming ?? false;
    this.explicitTx = options.explicitTx ?? false;
  }

  async apply(type: TxnType, amountCents: number): Promise<ApplyResult> {
    const timing: Record<string, number> = {};
    const add = (key: string, ms: number) => {
      if (this.enableTiming) timing[key] = (timing[key] ?? 0) + ms;
    };
    const totalStart = performance.now();
    let totalBackoffMs = 0;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let shouldRetry = false;
      const acquireStart = performance.now();
      const conn = await getConnection(this.pool, this.isolationLevel);
      add("pool_acquire", performance.now() - acquireStart);
      try {
        if (this.explicitTx) await conn.query("START TRANSACTION");

        let t = performance.now();
        const [headRows] = await conn.query<RowDataPacket[]>(
          "SELECT id, balance_after_cents FROM ledger_unique_prev ORDER BY id DESC LIMIT 1",
        );
        add("db_select", performance.now() - t);
        if (headRows.length === 0) {
          if (this.explicitTx) await conn.query("ROLLBACK");
          throw new GenesisMissingError("ledger_unique_prev is empty");
        }
        const headId = toSafeNumber(headRows[0].id, "id");
        const currentBalance = toSafeNumber(headRows[0].balance_after_cents, "balance_after_cents");

        let nextBalance: number;
        if (type === "credit") {
          nextBalance = currentBalance + amountCents;
        } else {
          if (currentBalance < amountCents) {
            if (this.explicitTx) await conn.query("ROLLBACK");
            throw new InsufficientFundsError();
          }
          nextBalance = currentBalance - amountCents;
        }
        assertBalanceComputable(nextBalance);

        t = performance.now();
        const [insertResult] = await conn.query(
          "INSERT INTO ledger_unique_prev (prev_id, entry_type, amount_cents, balance_after_cents) VALUES (?, ?, ?, ?)",
          [headId, type, amountCents, nextBalance],
        );
        add("db_insert", performance.now() - t);
        const newId = toSafeNumber((insertResult as { insertId: number }).insertId, "insertId");

        if (this.explicitTx) {
          t = performance.now();
          await conn.query("COMMIT");
          add("commit", performance.now() - t);
        }

        const result: ApplyResult = {
          id: newId,
          prev_id: headId,
          entry_type: type,
          amount_cents: amountCents,
          balance_after_cents: nextBalance,
          retries: attempt,
        };
        if (this.enableTiming) {
          timing.attempts = attempt + 1;
          timing.backoff_sleep_total = totalBackoffMs;
          timing.total = performance.now() - totalStart;
          result.timing_ms = timing;
        }
        return result;
      } catch (err) {
        if (this.explicitTx) {
          try {
            await conn.query("ROLLBACK");
          } catch {
            /* ignore rollback failure on a dying connection */
          }
        }
        const retryable =
          isDupEntry(err) || isDeadlockOrLockTimeout(err);
        const terminal =
          err instanceof InsufficientFundsError ||
          err instanceof GenesisMissingError ||
          (typeof err === "object" &&
            err !== null &&
            (err as { code?: string }).code === "BALANCE_LIMIT_EXCEEDED");
        if (retryable && !terminal) {
          if (attempt < this.maxRetries) {
            shouldRetry = true;
          } else {
            throw new LockContentionError("OPTIMISTIC_RETRY_EXHAUSTED", "Optimistic retry budget exhausted");
          }
        } else {
          throw err;
        }
      } finally {
        conn.release();
      }
      // Connection released in finally above: backoff never holds a pool slot.
      if (shouldRetry) {
        const waitMs = backoffMs(attempt, this.backoffBaseMs, this.backoffCapMs);
        totalBackoffMs += waitMs;
        await sleep(waitMs);
      }
    }
    throw new LockContentionError("OPTIMISTIC_RETRY_EXHAUSTED", "Optimistic retry budget exhausted");
  }

  async getBalance(): Promise<BalanceResult> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      "SELECT id, balance_after_cents FROM ledger_unique_prev ORDER BY id DESC LIMIT 1",
    );
    if (rows.length === 0) throw new GenesisMissingError("ledger_unique_prev is empty");
    return {
      id: toSafeNumber(rows[0].id, "id"),
      balance_after_cents: toSafeNumber(rows[0].balance_after_cents, "balance_after_cents"),
    };
  }

  async list(limit: number, offset: number): Promise<LedgerEntry[]> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, prev_id, entry_type, amount_cents, balance_after_cents, created_at FROM ledger_unique_prev ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`,
    );
    return rows.map((r) => ({
      id: toSafeNumber(r.id, "id"),
      prev_id: toSafeNumber(r.prev_id, "prev_id"),
      entry_type: r.entry_type,
      amount_cents: toSafeNumber(r.amount_cents, "amount_cents"),
      balance_after_cents: toSafeNumber(r.balance_after_cents, "balance_after_cents"),
      created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    }));
  }

  async verifyGenesis(): Promise<void> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS n FROM ledger_unique_prev WHERE entry_type = 'opening'",
    );
    const n = toSafeNumber(rows[0].n, "opening count");
    if (n !== 1) throw new GenesisMissingError(`expected exactly 1 opening row, found ${n}`);
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }
}
