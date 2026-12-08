import { readFile } from "node:fs/promises";
import { loadConfig, type IsolationLevel } from "../src/config.js";
import { createPool, sleep, type Pool, type PoolConnection } from "../src/db.js";

export function createTestPool(connectionLimit = 30): Pool {
  const cfg = loadConfig();
  return createPool({ ...cfg, dbPoolSize: connectionLimit });
}

export async function applySchema(pool: Pool): Promise<void> {
  const sql = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
  const statements = sql
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--") || l.trim() === ""));
  for (const stmt of statements) {
    // Strip leading comment-only lines but keep statement SQL intact.
    const cleaned = stmt
      .split("\n")
      .filter((l) => !l.trim().startsWith("--"))
      .join("\n")
      .trim();
    if (cleaned) await pool.query(cleaned);
  }
}

export interface ResetOptions {
  openingAutoIncrementStart?: number;
}

export async function resetForTest(pool: Pool, initialBalanceCents: number, opts: ResetOptions = {}): Promise<void> {
  await pool.query("TRUNCATE TABLE ledger_opening");
  await pool.query("TRUNCATE TABLE ledger_unique_prev");
  if (opts.openingAutoIncrementStart !== undefined) {
    await pool.query(`ALTER TABLE ledger_opening AUTO_INCREMENT = ${opts.openingAutoIncrementStart}`);
  }
  await pool.query(
    "INSERT INTO ledger_opening (entry_type, amount_cents, balance_after_cents) VALUES ('opening', 0, ?)",
    [initialBalanceCents],
  );
  await pool.query(
    "INSERT INTO ledger_unique_prev (prev_id, entry_type, amount_cents, balance_after_cents) VALUES (0, 'opening', 0, ?)",
    [initialBalanceCents],
  );
}

export async function setSessionIsolation(conn: PoolConnection, isolation: IsolationLevel): Promise<void> {
  await conn.query(`SET SESSION TRANSACTION ISOLATION LEVEL ${isolation}`);
}

let rootPool: Pool | null = null;

async function waitingLockCount(pool: Pool): Promise<number> {
  try {
    const [rows]: any[] = await pool.query(
      "SELECT COUNT(*) AS n FROM performance_schema.data_locks WHERE LOCK_STATUS = 'WAITING'",
    );
    return Number(rows[0].n);
  } catch (err: any) {
    const denied = err?.errno === 1142 || err?.errno === 1143 || String(err?.code ?? "").includes("ACCESS_DENIED");
    if (!denied) throw err;
    // App user lacks the grant (e.g. pre-existing volume): poll via root instead.
    if (!rootPool) {
      const cfg = loadConfig();
      rootPool = createPool({
        ...cfg,
        dbUser: "root",
        dbPassword: process.env.MYSQL_ROOT_PASSWORD ?? "root_pw",
        dbPoolSize: 2,
      });
    }
    const [rows]: any[] = await rootPool.query(
      "SELECT COUNT(*) AS n FROM performance_schema.data_locks WHERE LOCK_STATUS = 'WAITING'",
    );
    return Number(rows[0].n);
  }
}

export async function closeHelperPools(): Promise<void> {
  if (rootPool) {
    await rootPool.end();
    rootPool = null;
  }
}

/** Poll performance_schema until at least `minCount` row-lock waits are observed. */
export async function waitForRowLockWaits(pool: Pool, minCount = 1, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = 0;
  while (Date.now() < deadline) {
    last = await waitingLockCount(pool);
    if (last >= minCount) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for >=${minCount} row-lock waits (last observed ${last})`);
}

export async function balancesOf(pool: Pool, table: "ledger_opening" | "ledger_unique_prev"): Promise<number[]> {
  const [rows]: any[] = await pool.query(`SELECT balance_after_cents FROM ${table} ORDER BY id ASC`);
  return rows.map((r: any) => Number(r.balance_after_cents));
}

export async function rollbackQuietly(conn: PoolConnection): Promise<void> {
  try {
    await conn.query("ROLLBACK");
  } catch {
    /* already rolled back / committed */
  }
}
