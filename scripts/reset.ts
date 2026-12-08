import { loadConfig } from "../src/config.js";
import { createPool } from "../src/db.js";

/**
 * Truncate both ledger tables and seed exactly one genesis ("opening") row in each
 * with the requested initial balance. Asserts the post-seed state before returning.
 * Usage: pnpm reset -- --initial-balance 100000000
 */
export async function resetDatabase(
  pool: ReturnType<typeof createPool>,
  initialBalanceCents: number,
): Promise<void> {
  if (!Number.isSafeInteger(initialBalanceCents) || initialBalanceCents < 0) {
    throw new Error(`initial balance must be a non-negative safe integer, got ${initialBalanceCents}`);
  }
  await pool.query("TRUNCATE TABLE ledger_opening");
  await pool.query("TRUNCATE TABLE ledger_unique_prev");
  await pool.query(
    "INSERT INTO ledger_opening (entry_type, amount_cents, balance_after_cents) VALUES ('opening', 0, ?)",
    [initialBalanceCents],
  );
  await pool.query(
    "INSERT INTO ledger_unique_prev (prev_id, entry_type, amount_cents, balance_after_cents) VALUES (0, 'opening', 0, ?)",
    [initialBalanceCents],
  );

  const [a]: any[] = await pool.query("SELECT COUNT(*) AS n FROM ledger_opening");
  const [b]: any[] = await pool.query("SELECT COUNT(*) AS n FROM ledger_unique_prev");
  const [ga]: any[] = await pool.query(
    "SELECT balance_after_cents FROM ledger_opening WHERE entry_type = 'opening'",
  );
  const [gb]: any[] = await pool.query(
    "SELECT balance_after_cents, prev_id FROM ledger_unique_prev WHERE entry_type = 'opening'",
  );
  const assertEq = (cond: boolean, msg: string) => {
    if (!cond) throw new Error(`reset assertion failed: ${msg}`);
  };
  assertEq(Number(a[0].n) === 1, `ledger_opening rows=${a[0].n}`);
  assertEq(Number(b[0].n) === 1, `ledger_unique_prev rows=${b[0].n}`);
  assertEq(Number(ga[0].balance_after_cents) === initialBalanceCents, "opening balance mismatch");
  assertEq(Number(gb[0].balance_after_cents) === initialBalanceCents, "unique_prev balance mismatch");
  assertEq(Number(gb[0].prev_id) === 0, "unique_prev genesis prev_id must be 0");
}

function parseInitialBalance(argv: string[]): number {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--initial-balance=")) return Number(arg.split("=")[1]);
    if (arg === "--initial-balance") return Number(argv[i + 1]);
  }
  return 0;
}

const isMain = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const cfg = loadConfig();
  const initialBalance = parseInitialBalance(process.argv.slice(2));
  const pool = createPool({ ...cfg, dbPoolSize: 5 });
  try {
    await resetDatabase(pool, initialBalance);
    console.log(`reset ok: initial_balance_cents=${initialBalance} (both tables, 1 opening row each)`);
  } finally {
    await pool.end();
  }
}
