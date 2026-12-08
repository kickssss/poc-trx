import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RowDataPacket } from "mysql2/promise";
import { createTestPool, applySchema, resetForTest, setSessionIsolation, waitForRowLockWaits, balancesOf, rollbackQuietly, closeHelperPools } from "./helpers.js";
import { verifyLedgerTable } from "../scripts/verify.js";
import { UniquePrevStrategy } from "../src/ledger/unique-prev.js";
import type { Pool, PoolConnection } from "../src/db.js";

let pool: Pool;

const latestForUpdate = async (conn: PoolConnection, table = "ledger_opening") => {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT id, balance_after_cents FROM ${table} ORDER BY id DESC LIMIT 1 FOR UPDATE`,
  );
  return rows[0];
};

const lockOpening = async (conn: PoolConnection) => {
  const [rows] = await conn.query<RowDataPacket[]>(
    "SELECT id FROM ledger_opening WHERE entry_type = 'opening' ORDER BY id ASC LIMIT 1 FOR UPDATE",
  );
  return rows[0];
};

const latestPlain = async (conn: PoolConnection, table = "ledger_opening") => {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT id, balance_after_cents FROM ${table} ORDER BY id DESC LIMIT 1`,
  );
  return rows[0];
};

beforeAll(async () => {
  pool = createTestPool(10);
  await applySchema(pool);
});

afterAll(async () => {
  await closeHelperPools();
  await pool.end();
});

describe("deterministic locking proofs", () => {
  it("proof 1: naive latest-row lock breaks the chain in READ COMMITTED", async () => {
    await resetForTest(pool, 1000);
    const connA = await pool.getConnection();
    const connB = await pool.getConnection();
    try {
      await setSessionIsolation(connA, "READ COMMITTED");
      await setSessionIsolation(connB, "READ COMMITTED");

      await connA.query("START TRANSACTION");
      const aHead = await latestForUpdate(connA);
      expect(Number(aHead.balance_after_cents)).toBe(1000);

      await connB.query("START TRANSACTION");
      const bSelect = latestForUpdate(connB); // blocks on the head row A holds
      await waitForRowLockWaits(pool, 1);

      await connA.query(
        "INSERT INTO ledger_opening (entry_type, amount_cents, balance_after_cents) VALUES ('credit', 500, 1500)",
      );
      await connA.query("COMMIT");

      // B resumes parked on the OLD head row: balance_after never changed on that row,
      // so B still computes from 1000 and misses A's new row entirely.
      const bHead = await bSelect;
      expect(Number(bHead.balance_after_cents)).toBe(1000);
      await connB.query(
        "INSERT INTO ledger_opening (entry_type, amount_cents, balance_after_cents) VALUES ('credit', 300, ?)",
        [Number(bHead.balance_after_cents) + 300],
      );
      await connB.query("COMMIT");

      expect(await balancesOf(pool, "ledger_opening")).toEqual([1000, 1500, 1300]);
      await expect(verifyLedgerTable(pool, "ledger_opening")).rejects.toThrow("broken chain");
    } finally {
      await rollbackQuietly(connA);
      await rollbackQuietly(connB);
      connA.release();
      connB.release();
    }
  });

  it("proof 2: naive latest-row lock deadlocks in REPEATABLE READ (gap locks)", async () => {
    await resetForTest(pool, 1000);
    const connA = await pool.getConnection();
    const connB = await pool.getConnection();
    try {
      await setSessionIsolation(connA, "REPEATABLE READ");
      await setSessionIsolation(connB, "REPEATABLE READ");

      await connA.query("START TRANSACTION");
      await latestForUpdate(connA); // A: gap (head,+inf) + row lock on head

      await connB.query("START TRANSACTION");
      let bError: any = null;
      let bSettled = false;
      const bSelect = latestForUpdate(connB).then(
        () => { bSettled = true; },
        (e) => { bSettled = true; bError = e; },
      );
      await waitForRowLockWaits(pool, 1); // B holds the gap lock, waits on A's row lock

      let aError: any = null;
      let aSettled = false;
      const aInsert = connA
        .query("INSERT INTO ledger_opening (entry_type, amount_cents, balance_after_cents) VALUES ('credit', 500, 1500)")
        .then(
          () => { aSettled = true; },
          (e) => { aSettled = true; aError = e; },
        );

      const deadline = Date.now() + 10_000;
      while (!aSettled && !bSettled && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(aSettled || bSettled).toBe(true);

      // Give the survivor a moment to finish its in-flight statement, then roll both back.
      await new Promise((r) => setTimeout(r, 200));
      await rollbackQuietly(connA);
      await rollbackQuietly(connB);
      await Promise.allSettled([aInsert, bSelect]);

      const errors = [aError, bError].filter(Boolean);
      expect(errors.length).toBeGreaterThanOrEqual(1);
      for (const e of errors) {
        expect(e.errno === 1213 || e.code === "ER_LOCK_DEADLOCK").toBe(true);
      }
      // Nothing committed: only the genesis row remains, chain intact.
      expect(await balancesOf(pool, "ledger_opening")).toEqual([1000]);
      await expect(verifyLedgerTable(pool, "ledger_opening")).resolves.toBeTruthy();
    } finally {
      await rollbackQuietly(connA);
      await rollbackQuietly(connB);
      connA.release();
      connB.release();
    }
  });

  it("proof 3: two-step lock-then-reread on the MOVING head still breaks with 3 writers (RC)", async () => {
    await resetForTest(pool, 1000);
    const connA = await pool.getConnection();
    const connB = await pool.getConnection();
    const connC = await pool.getConnection();
    try {
      for (const c of [connA, connB, connC]) await setSessionIsolation(c, "READ COMMITTED");

      // A locks head (1000) and inserts row2=1500, commits. B was blocked in its step 1 on the old head.
      await connA.query("START TRANSACTION");
      await latestForUpdate(connA);
      await connB.query("START TRANSACTION");
      const bStep1 = latestForUpdate(connB);
      await waitForRowLockWaits(pool, 1);
      await connA.query(
        "INSERT INTO ledger_opening (entry_type, amount_cents, balance_after_cents) VALUES ('credit', 500, 1500)",
      );
      await connA.query("COMMIT");
      const bLocked = await bStep1; // B now holds the OLD head row lock
      expect(Number(bLocked.balance_after_cents)).toBe(1000);

      // C's step 1 locks the NEW head (1500) — B holds the old row, not this one.
      await connC.query("START TRANSACTION");
      await latestForUpdate(connC);

      // B's step 2 (fresh re-read of latest FOR UPDATE) now blocks on the row C holds.
      const bStep2 = latestForUpdate(connB);
      await waitForRowLockWaits(pool, 1);

      // C finishes: inserts 1700 and commits.
      await connC.query(
        "INSERT INTO ledger_opening (entry_type, amount_cents, balance_after_cents) VALUES ('credit', 200, 1700)",
      );
      await connC.query("COMMIT");

      // B's step-2 scan resumes parked at the old head row: it sees 1500, never C's 1700.
      const bHead = await bStep2;
      expect(Number(bHead.balance_after_cents)).toBe(1500);
      await connB.query(
        "INSERT INTO ledger_opening (entry_type, amount_cents, balance_after_cents) VALUES ('credit', 300, ?)",
        [Number(bHead.balance_after_cents) + 300],
      );
      await connB.query("COMMIT");

      // Commit order A(+500), C(+200), B(+300) should end at 2000; broken chain ends at 1800.
      expect(await balancesOf(pool, "ledger_opening")).toEqual([1000, 1500, 1700, 1800]);
      await expect(verifyLedgerTable(pool, "ledger_opening")).rejects.toThrow("broken chain");
    } finally {
      for (const c of [connA, connB, connC]) await rollbackQuietly(c);
      connA.release();
      connB.release();
      connC.release();
    }
  });

  it.each(["READ COMMITTED", "REPEATABLE READ"] as const)(
    "proof 4: opening_lock holds with 3 writers (%s), incl. non-1 opening id",
    async (isolation) => {
      for (const autoInc of [undefined, 100] as const) {
        await resetForTest(pool, 1000, autoInc ? { openingAutoIncrementStart: autoInc } : {});
        if (autoInc) {
          const [rows]: any[] = await pool.query(
            "SELECT id FROM ledger_opening WHERE entry_type = 'opening'",
          );
          expect(Number(rows[0].id)).toBe(100);
        }
        const connA = await pool.getConnection();
        const connB = await pool.getConnection();
        const connC = await pool.getConnection();
        try {
          for (const c of [connA, connB, connC]) await setSessionIsolation(c, isolation);

          await connA.query("START TRANSACTION");
          await lockOpening(connA);
          const aHead = await latestPlain(connA);
          await connA.query(
            "INSERT INTO ledger_opening (entry_type, amount_cents, balance_after_cents) VALUES ('credit', 500, ?)",
            [Number(aHead.balance_after_cents) + 500],
          );

          const writer = async (conn: PoolConnection, amount: number) => {
            await conn.query("START TRANSACTION");
            await lockOpening(conn); // B and C queue here BEFORE reading any balance
            const head = await latestPlain(conn);
            await conn.query(
              "INSERT INTO ledger_opening (entry_type, amount_cents, balance_after_cents) VALUES ('credit', ?, ?)",
              [amount, Number(head.balance_after_cents) + amount],
            );
            await conn.query("COMMIT");
          };
          const bDone = writer(connB, 300);
          const cDone = writer(connC, 200);
          await waitForRowLockWaits(pool, 2);

          await connA.query("COMMIT");
          await Promise.all([bDone, cDone]); // no deadlock, no stale read

          expect(await balancesOf(pool, "ledger_opening")).toEqual([1000, 1500, 1800, 2000]);
          await expect(verifyLedgerTable(pool, "ledger_opening")).resolves.toBeTruthy();
        } finally {
          for (const c of [connA, connB, connC]) await rollbackQuietly(c);
          connA.release();
          connB.release();
          connC.release();
        }
      }
    },
  );

  it.each(["READ COMMITTED", "REPEATABLE READ"] as const)(
    "proof 5: unique_prev holds with 3 simultaneous readers/racers (%s)",
    async (isolation) => {
      await resetForTest(pool, 1000);
      const conns = await Promise.all([pool.getConnection(), pool.getConnection(), pool.getConnection()]);
      const amounts = [500, 300, 200];
      try {
        for (const c of conns) await setSessionIsolation(c, isolation);

        // All three read the same head, then race to INSERT with prev_id = head.id.
        const heads = await Promise.all(conns.map((c) => latestPlain(c, "ledger_unique_prev")));
        const headId = Number(heads[0].id);
        for (const h of heads) expect(Number(h.id)).toBe(headId);

        const inserts = conns.map((c, i) =>
          c.query(
            "INSERT INTO ledger_unique_prev (prev_id, entry_type, amount_cents, balance_after_cents) VALUES (?, 'credit', ?, ?)",
            [headId, amounts[i], 1000 + amounts[i]],
          ),
        );
        const settled = await Promise.allSettled(inserts);
        const fulfilledIdx = settled.findIndex((s) => s.status === "fulfilled");
        expect(fulfilledIdx).toBeGreaterThanOrEqual(0);
        expect(settled.filter((s) => s.status === "fulfilled").length).toBe(1);
        for (const s of settled) {
          if (s.status === "rejected") {
            expect(s.reason.errno === 1062 || s.reason.code === "ER_DUP_ENTRY").toBe(true);
          }
        }

        // Losers go through the real strategy retry loop with the remaining amounts.
        const strategy = new UniquePrevStrategy(pool, isolation, { maxRetries: 500 });
        const remaining = amounts.filter((_, i) => i !== fulfilledIdx);
        const results = await Promise.allSettled(remaining.map((a) => strategy.apply("credit", a)));
        expect(results.every((r) => r.status === "fulfilled")).toBe(true);

        const balances = await balancesOf(pool, "ledger_unique_prev");
        expect(balances.length).toBe(4);
        expect(balances[0]).toBe(1000);
        expect(balances[1]).toBe(1000 + amounts[fulfilledIdx]);
        expect(balances[3]).toBe(2000);

        const report = await verifyLedgerTable(pool, "ledger_unique_prev");
        expect(report.finalBalance).toBe(2000);
        expect(report.rows).toBe(4);
      } finally {
        for (const c of conns) {
          await rollbackQuietly(c);
          c.release();
        }
      }
    },
  );
});
