import mysql, { type Pool, type PoolConnection } from "mysql2/promise";
import { parseIsolationLevel, type AppConfig, type IsolationLevel } from "./config.js";

export type { Pool, PoolConnection };

export function createPool(cfg: Pick<AppConfig, "dbHost" | "dbPort" | "dbUser" | "dbPassword" | "dbName" | "dbPoolSize">): Pool {
  return mysql.createPool({
    host: cfg.dbHost,
    port: cfg.dbPort,
    user: cfg.dbUser,
    password: cfg.dbPassword,
    database: cfg.dbName,
    connectionLimit: cfg.dbPoolSize,
    waitForConnections: true,
    queueLimit: 0,
    // BIGINT values outside JS safe range come back as strings instead of lossy numbers.
    // Localhost POC over a Docker-published port; needed for first-time caching_sha2 auth.
    allowPublicKeyRetrieval: true,
    supportBigNumbers: true,
    bigNumberStrings: false,
    multipleStatements: false,
  });
}

/**
 * Connections are initialized with the configured session isolation exactly once
 * (tracked per physical connection). If the same pool is ever used with a
 * different isolation level, the session is reset on next checkout.
 */
const initializedWith = new WeakMap<PoolConnection, IsolationLevel>();

export async function getConnection(pool: Pool, isolationLevel: IsolationLevel): Promise<PoolConnection> {
  const conn = await pool.getConnection();
  try {
    if (initializedWith.get(conn) !== isolationLevel) {
      // Whitelisted literal only (parseIsolationLevel); never interpolate raw env.
      await conn.query(`SET SESSION TRANSACTION ISOLATION LEVEL ${parseIsolationLevel(isolationLevel)}`);
      initializedWith.set(conn, isolationLevel);
    }
    return conn;
  } catch (err) {
    conn.release();
    throw err;
  }
}

export function isDeadlockOrLockTimeout(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: string; errno?: number };
  return e.code === "ER_LOCK_DEADLOCK" || e.code === "ER_LOCK_WAIT_TIMEOUT" || e.errno === 1213 || e.errno === 1205;
}

export function isDupEntry(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: string; errno?: number };
  return e.code === "ER_DUP_ENTRY" || e.errno === 1062;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Full-jitter exponential backoff: random(0, min(cap, base * 2^attempt)). */
export function backoffMs(attempt: number, baseMs: number, capMs: number): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.floor(Math.random() * (ceiling + 1));
}

export function toSafeNumber(value: unknown, field: string): number {
  const n = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`${field} is outside the JS safe-integer range: ${String(value)}`);
  }
  return n;
}
