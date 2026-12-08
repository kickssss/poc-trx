import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestPool, applySchema, resetForTest, balancesOf } from "./helpers.js";
import { verifyLedgerTable } from "../scripts/verify.js";
import { OpeningLockStrategy } from "../src/ledger/opening-lock.js";
import { UniquePrevStrategy } from "../src/ledger/unique-prev.js";
import { InsufficientFundsError, type ApplyResult, type TxnType } from "../src/ledger/types.js";
import type { IsolationLevel } from "../src/config.js";
import type { Pool } from "../src/db.js";

let pool: Pool;

beforeAll(async () => {
  pool = createTestPool(30);
  await applySchema(pool);
});

afterAll(async () => {
  await pool.end();
});

interface Op {
  type: TxnType;
  amount: number;
}

function errorCode(e: unknown): string {
  if (e instanceof InsufficientFundsError) return "INSUFFICIENT_FUNDS";
  if (typeof e === "object" && e !== null && "code" in e) return String((e as { code?: unknown }).code);
  return "UNKNOWN";
}

/** Expected balance from actual successful operations only (Pattern B may legitimately 409 stale debits). */
function expectedFromSuccesses(opening: number, ops: Op[], settled: PromiseSettledResult<ApplyResult>[]): number {
  let expected = opening;
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") {
      expected += ops[i].type === "credit" ? ops[i].amount : -ops[i].amount;
    }
  });
  return expected;
}

for (const isolation of ["READ COMMITTED", "REPEATABLE READ"] as IsolationLevel[]) {
  describe(`concurrency @ ${isolation}`, () => {
    const makeOpening = (opts = {}) =>
      new OpeningLockStrategy(pool, isolation, opts);
    // Correctness tests use a large retry budget (see PRD §8); benchmark default is 40.
    const makeUnique = (opts: Record<string, unknown> = {}) =>
      new UniquePrevStrategy(pool, isolation, { maxRetries: 500, backoffBaseMs: 2, backoffCapMs: 50, ...opts });

    it("opening_lock: 100 concurrent mixed ops, exact total, chain intact", async () => {
      const opening = 100_000_000;
      await resetForTest(pool, opening);
      const strategy = makeOpening();
      const ops: Op[] = [
        ...Array.from({ length: 50 }, () => ({ type: "credit" as const, amount: 100 })),
        ...Array.from({ length: 50 }, () => ({ type: "debit" as const, amount: 100 })),
      ];
      const settled = await Promise.allSettled(ops.map((o) => strategy.apply(o.type, o.amount)));
      expect(settled.filter((s) => s.status === "fulfilled").length).toBe(100);
      const bal = await strategy.getBalance();
      expect(bal.balance_after_cents).toBe(opening); // credits and debits cancel
      await expect(verifyLedgerTable(pool, "ledger_opening")).resolves.toMatchObject({ rows: 101, finalBalance: opening });
    });

    it("unique_prev: 100 concurrent mixed ops, balance matches actual successes, chain intact", async () => {
      const opening = 100_000_000;
      await resetForTest(pool, opening);
      const strategy = makeUnique();
      const ops: Op[] = [
        ...Array.from({ length: 50 }, () => ({ type: "credit" as const, amount: 100 })),
        ...Array.from({ length: 50 }, () => ({ type: "debit" as const, amount: 100 })),
      ];
      const settled = await Promise.allSettled(ops.map((o) => strategy.apply(o.type, o.amount)));
      const rejected = settled.filter((s) => s.status === "rejected") as PromiseRejectedResult[];
      for (const r of rejected) {
        // Only documented outcomes allowed: stale-read 409 or (budget) 503. Never 500-class corruption.
        expect(["INSUFFICIENT_FUNDS", "OPTIMISTIC_RETRY_EXHAUSTED"]).toContain(errorCode(r.reason));
      }
      const bal = await strategy.getBalance();
      expect(bal.balance_after_cents).toBe(expectedFromSuccesses(opening, ops, settled));
      expect(bal.balance_after_cents).toBeGreaterThanOrEqual(0);
      const report = await verifyLedgerTable(pool, "ledger_unique_prev");
      expect(report.finalBalance).toBe(bal.balance_after_cents);
    });

    it("opening_lock: last-dollar race — exactly 3 of 50 debits succeed", async () => {
      await resetForTest(pool, 1000);
      const strategy = makeOpening();
      const settled = await Promise.allSettled(Array.from({ length: 50 }, () => strategy.apply("debit", 300)));
      expect(settled.filter((s) => s.status === "fulfilled").length).toBe(3);
      const rejected = settled.filter((s) => s.status === "rejected") as PromiseRejectedResult[];
      expect(rejected.length).toBe(47);
      for (const r of rejected) expect(r.reason).toBeInstanceOf(InsufficientFundsError);
      expect((await strategy.getBalance()).balance_after_cents).toBe(100);
      await expect(verifyLedgerTable(pool, "ledger_opening")).resolves.toMatchObject({ finalBalance: 100 });
    });

    it("unique_prev: last-dollar race — exactly 3 succeed, never negative", async () => {
      await resetForTest(pool, 1000);
      const strategy = makeUnique();
      const settled = await Promise.allSettled(Array.from({ length: 50 }, () => strategy.apply("debit", 300)));
      expect(settled.filter((s) => s.status === "fulfilled").length).toBe(3);
      const rejected = settled.filter((s) => s.status === "rejected") as PromiseRejectedResult[];
      expect(rejected.length).toBe(47);
      for (const r of rejected) {
        expect(["INSUFFICIENT_FUNDS", "OPTIMISTIC_RETRY_EXHAUSTED"]).toContain(errorCode(r.reason));
      }
      expect((await strategy.getBalance()).balance_after_cents).toBe(100);
      expect(await balancesOf(pool, "ledger_unique_prev")).toEqual([1000, 700, 400, 100]);
      await expect(verifyLedgerTable(pool, "ledger_unique_prev")).resolves.toMatchObject({ finalBalance: 100 });
    });

    it("opening_lock: genesis race — 50 concurrent first credits from zero balance", async () => {
      await resetForTest(pool, 0);
      const strategy = makeOpening();
      const settled = await Promise.allSettled(Array.from({ length: 50 }, () => strategy.apply("credit", 100)));
      expect(settled.filter((s) => s.status === "fulfilled").length).toBe(50);
      expect((await strategy.getBalance()).balance_after_cents).toBe(5000);
      await expect(verifyLedgerTable(pool, "ledger_opening")).resolves.toMatchObject({ rows: 51, finalBalance: 5000 });
    });

    it("unique_prev: genesis race — 50 concurrent first credits from zero balance", async () => {
      await resetForTest(pool, 0);
      const strategy = makeUnique();
      const settled = await Promise.allSettled(Array.from({ length: 50 }, () => strategy.apply("credit", 100)));
      const rejected = settled.filter((s) => s.status === "rejected") as PromiseRejectedResult[];
      for (const r of rejected) expect(errorCode(r.reason)).toBe("OPTIMISTIC_RETRY_EXHAUSTED");
      const bal = await strategy.getBalance();
      expect(bal.balance_after_cents).toBe(settled.filter((s) => s.status === "fulfilled").length * 100);
      const report = await verifyLedgerTable(pool, "ledger_unique_prev");
      expect(report.finalBalance).toBe(bal.balance_after_cents);
      expect(report.rows).toBe(1 + settled.filter((s) => s.status === "fulfilled").length);
    });

    it("opening_lock: forced error after INSERT rolls back balance and row count", async () => {
      await resetForTest(pool, 1000);
      const ok = makeOpening();
      await ok.apply("credit", 500);
      expect((await ok.getBalance()).balance_after_cents).toBe(1500);

      const failing = makeOpening({
        afterInsert: () => {
          throw new Error("forced failure after insert");
        },
      });
      await expect(failing.apply("credit", 500)).rejects.toThrow("forced failure after insert");
      expect((await ok.getBalance()).balance_after_cents).toBe(1500);
      await expect(verifyLedgerTable(pool, "ledger_opening")).resolves.toMatchObject({ rows: 2, finalBalance: 1500 });
    });

    it("unique_prev explicit-tx mode: concurrent credits all land (rollback + fresh snapshot per retry)", async () => {
      await resetForTest(pool, 1000);
      const strategy = makeUnique({ explicitTx: true, maxRetries: 200 });
      const settled = await Promise.allSettled(Array.from({ length: 10 }, () => strategy.apply("credit", 100)));
      expect(settled.filter((s) => s.status === "fulfilled").length).toBe(10);
      expect((await strategy.getBalance()).balance_after_cents).toBe(2000);
      await expect(verifyLedgerTable(pool, "ledger_unique_prev")).resolves.toMatchObject({ rows: 11, finalBalance: 2000 });
    });
  });
}
