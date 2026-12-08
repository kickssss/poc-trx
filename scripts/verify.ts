import { loadConfig } from "../src/config.js";
import { createPool, toSafeNumber, type Pool } from "../src/db.js";

export interface VerifyReport {
  table: string;
  rows: number;
  openingBalance: number;
  finalBalance: number;
  burnedIds: number;
}

/**
 * Re-check all DB invariants for one ledger table by scanning ORDER BY id ASC:
 * exactly one opening row first, non-negative balances, continuous balance chain,
 * (unique_prev only) prev_id linked-list integrity, and sum == final balance.
 * Throws on the first violation with row context.
 */
export async function verifyLedgerTable(pool: Pool, table: "ledger_opening" | "ledger_unique_prev"): Promise<VerifyReport> {
  const isUnique = table === "ledger_unique_prev";
  const cols = isUnique
    ? "id, prev_id, entry_type, amount_cents, balance_after_cents"
    : "id, entry_type, amount_cents, balance_after_cents";
  const [rows] = (await pool.query(`SELECT ${cols} FROM ${table} ORDER BY id ASC`)) as any[];

  const fail = (msg: string): never => {
    throw new Error(`[${table}] invariant violated: ${msg}`);
  };
  if (rows.length === 0) fail("table is empty (genesis row missing)");

  const first = rows[0];
  if (first.entry_type !== "opening") fail(`first row id=${first.id} is ${first.entry_type}, expected opening`);
  if (Number(first.amount_cents) !== 0) fail(`opening row id=${first.id} has amount != 0`);
  if (isUnique && Number(first.prev_id) !== 0) fail(`genesis prev_id=${first.prev_id}, expected 0`);

  let openingCount = 0;
  let sum = 0;
  let prevRow: any = null;
  for (const row of rows) {
    const amount = toSafeNumber(row.amount_cents, "amount_cents");
    const balance = toSafeNumber(row.balance_after_cents, "balance_after_cents");
    if (balance < 0) fail(`negative balance at id=${row.id}: ${balance}`);
    if (row.entry_type === "opening") {
      openingCount++;
      if (prevRow !== null) fail(`opening row at id=${row.id} is not first`);
    } else if (row.entry_type === "credit" || row.entry_type === "debit") {
      if (amount <= 0) fail(`non-positive amount at id=${row.id}: ${amount}`);
      const expected = prevRow.balance_after_cents + (row.entry_type === "credit" ? amount : -amount);
      if (balance !== expected) {
        fail(`broken chain at id=${row.id}: prev=${prevRow.balance_after_cents} ${row.entry_type} ${amount} => expected ${expected}, got ${balance}`);
      }
      if (isUnique && Number(row.prev_id) !== Number(prevRow.id)) {
        fail(`broken prev_id chain at id=${row.id}: prev_id=${row.prev_id}, expected ${prevRow.id}`);
      }
      sum += row.entry_type === "credit" ? amount : -amount;
    } else {
      fail(`unknown entry_type "${row.entry_type}" at id=${row.id}`);
    }
    prevRow = row;
  }
  if (openingCount !== 1) fail(`expected exactly 1 opening row, found ${openingCount}`);

  const openingBalance = toSafeNumber(first.balance_after_cents, "opening balance");
  const finalBalance = toSafeNumber(prevRow.balance_after_cents, "final balance");
  if (finalBalance !== openingBalance + sum) {
    fail(`sum mismatch: opening ${openingBalance} + net ${sum} = ${openingBalance + sum}, final = ${finalBalance}`);
  }

  const maxId = toSafeNumber(prevRow.id, "max id");
  return {
    table,
    rows: rows.length,
    openingBalance,
    finalBalance,
    // IDs consumed but not present as committed rows (optimistic collisions burn ids).
    burnedIds: maxId - rows.length,
  };
}

function parseArgs(argv: string[]): { expectedWrites?: number; allowTimeoutDelta: boolean; tables: string[] } {
  let expectedWrites: number | undefined;
  let allowTimeoutDelta = false;
  const tables: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--expected-writes=")) expectedWrites = Number(arg.split("=")[1]);
    else if (arg === "--expected-writes") expectedWrites = Number(argv[++i]);
    else if (arg.startsWith("--table=")) tables.push(arg.split("=")[1]);
    else if (arg === "--table") tables.push(argv[++i]);
    else if (arg === "--allow-timeout-delta") allowTimeoutDelta = true;
  }
  return { expectedWrites, allowTimeoutDelta, tables };
}

const isMain = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const cfg = loadConfig();
  const { expectedWrites, allowTimeoutDelta, tables } = parseArgs(process.argv.slice(2));
  const pool = createPool({ ...cfg, dbPoolSize: 5 });
  try {
    const toCheck: Array<"ledger_opening" | "ledger_unique_prev"> =
      tables.length > 0
        ? (tables.filter((t) => t === "ledger_opening" || t === "ledger_unique_prev") as Array<
            "ledger_opening" | "ledger_unique_prev"
          >)
        : ["ledger_opening", "ledger_unique_prev"];
    let failed = false;
    for (const table of toCheck) {
      try {
        const report = await verifyLedgerTable(pool, table);
        console.log(
          `PASS ${table}: rows=${report.rows} opening=${report.openingBalance} final=${report.finalBalance} burned_ids=${report.burnedIds}`,
        );
        if (expectedWrites !== undefined) {
          const committed = report.rows - 1;
          const delta = committed - expectedWrites;
          if (delta !== 0) {
            const msg = `${table}: committed writes=${committed} but expected-writes=${expectedWrites} (delta=${delta})`;
            if (allowTimeoutDelta && delta > 0) {
              console.warn(`WARN ${msg} — treated as timed-out-after-commit (--allow-timeout-delta)`);
            } else {
              console.error(`FAIL ${msg}`);
              failed = true;
            }
          }
        }
      } catch (err) {
        console.error(`FAIL ${table}: ${err instanceof Error ? err.message : err}`);
        failed = true;
      }
    }
    process.exit(failed ? 1 : 0);
  } finally {
    await pool.end();
  }
}
