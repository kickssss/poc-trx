# PRD (Deferred): TigerBeetle Double-Entry Accounting Ledger — Throughput, Batching & Consistency Benchmark POC

**Status:** Deferred — Phase 2 (implement after MySQL v1 baseline in [PRD.md](/home/kuldeep/code/tmp/poc-trx/PRD.md) is built and benchmarked)  
**Companion Baseline PRD:** [PRD.md](/home/kuldeep/code/tmp/poc-trx/PRD.md) (MySQL 8.4 `opening_lock` vs `unique_prev`)  
**Workspace:** `/home/kuldeep/code/tmp/poc-trx`  
**Owner:** Engineering  
**Date:** 2026-12-09  

---

## 0. Deferral Policy & Trigger Criteria

This PRD is intentionally **deferred** until the MySQL v1 baseline in [PRD.md](/home/kuldeep/code/tmp/poc-trx/PRD.md) is complete.

**Why defer:**
- Keeps Phase 1 focused on isolating MySQL InnoDB pessimistic locking (`opening_lock`) vs optimistic chaining (`unique_prev`) without scope creep.
- Establishes a verified MySQL baseline (`RESULTS.md`) on the exact same host hardware before measuring how far a purpose-built financial transactions database (TigerBeetle) moves the throughput/latency frontier.

**Un-deferral trigger:**
1. All MySQL correctness tests (`tests/locking-proofs.test.ts` + `tests/concurrency.test.ts`) are green.
2. MySQL `RESULTS.md` is generated and verified.
3. User explicitly instructs to start Phase 2 (TigerBeetle).

**Zero-disruption contract:** Implementing this PRD must NOT alter MySQL schemas, MySQL strategy hot paths, or existing k6 load scripts (`S1–S4`). TigerBeetle plugs into the same Hono server via `LEDGER_STRATEGY` and runs the exact same k6 workloads.

---

## 1. Problem Statement & Objective

Implement the **same single-wallet accounting ledger HTTP service** (credit, debit, balance, history, strict no-overdraft, integer minor units, zero lost updates) backed by **[TigerBeetle](https://docs.tigerbeetle.com/)** instead of MySQL, and benchmark it head-to-head against the MySQL `opening_lock` and `unique_prev` results from [PRD.md](/home/kuldeep/code/tmp/poc-trx/PRD.md).

Specifically, quantify:
1. **Hot-wallet scaling under strict durability (`O_DIRECT` + `io_uring`):** How TigerBeetle's single-threaded deterministic execution + automatic client request batching compares against MySQL's `FOR UPDATE` queue and `UNIQUE(prev_id)` retry loop at `1 → 200+` VUs.
2. **Synchronous `balance_after` parity cost:** Compare idiomatic TigerBeetle writes (`tb_write_only`, 1 round-trip) against MySQL-payload-parity writes (`tb_write_plus_balance`, 2 round-trips fetching the exact point-in-time balance snapshot via `AccountFlags.history`).
3. **HTTP vs Engine ceiling:** Isolate Node.js/Hono HTTP + JSON overhead from raw TigerBeetle auto-batching and explicit bulk-batching throughput via a direct-client microbenchmark (`scripts/bench-direct-tb.ts`).
4. **Single-node vs Consensus cost (optional stretch):** Compare `replica-count=1` (direct apples-to-apples with single-node MySQL) against a local `replica-count=3` VSR quorum cluster.

### 1.1 Architectural Translation: MySQL (`PRD.md`) → TigerBeetle

| Concept | MySQL 8.4 (`PRD.md`) | TigerBeetle (`PRD-TIGERBEETLE.md`) |
|---|---|---|
| **Storage model** | Single-entry append-only table (`ledger_opening` / `ledger_unique_prev`) | Strictly double-entry: **2 accounts** (`treasury` + `wallet`) + immutable `transfers` |
| **Opening balance** | Mandatory `entry_type = 'opening'` genesis row | 2 created accounts + 1 opening transfer (`treasury → wallet`) when `initial_balance > 0` |
| **Concurrency control** | Pessimistic `FOR UPDATE` on opening row OR optimistic `UNIQUE(prev_id)` + `1062` retry | Single-threaded deterministic state machine (zero locks, zero deadlocks, zero retries) + automatic client batching |
| **Overdraft prevention** | App check under lock + `CHECK (balance_after_cents >= 0)` | Native engine invariant: `AccountFlags.debits_must_not_exceed_credits` → rejects with `CreateTransferStatus.exceeds_credits` |
| **Entry identifier** | Server `AUTO_INCREMENT BIGINT` (`1, 2, 3...`) | Client-generated 128-bit time-ordered `id()` (serialized as string in JSON) + server-assigned monotonic 64-bit nanosecond `timestamp` |
| **Running balance history** | Stored column `balance_after_cents` on every row | Enabled via `AccountFlags.history`; queried via `getAccountBalances` correlated by exact transfer `timestamp` |
| **Connection model** | Connection pool (`DB_POOL_SIZE = 250`, 1 conn per in-flight tx) | **Single shared client instance** (`createClient`) multiplexing all concurrent Hono requests into wire batches |
| **Isolation levels** | `READ COMMITTED` vs `REPEATABLE READ` | **Strict serializability** only (linearizable + serializable; no weaker levels) |
| **Durability modes** | `strict` (`fsync` every commit) vs `relaxed` (OS page cache) | Always strictly durable (`O_DIRECT` + `io_uring`, no relaxed/no-fsync mode; `--development` fallback only if host blocks `O_DIRECT`) |
| **Clean reset between cells** | `TRUNCATE TABLE` + re-seed opening row | Stop replica → delete `0_0.tigerbeetle` → `tigerbeetle format` → restart → seed accounts + opening transfer |

---

## 2. Scope

### In Scope (Phase 2)
- Single global wallet balance (modeled as 2 TigerBeetle accounts: `treasury` + `wallet` on `ledger = 1`).
- Positive integer minor units (`amount_cents` validated identically to `PRD.md`: `1 <= amount_cents <= Number.MAX_SAFE_INTEGER`, converted to `bigint` for TigerBeetle 128-bit `amount`).
- Strict no-overdraft enforced natively by TigerBeetle (`AccountFlags.debits_must_not_exceed_credits`).
- Two strategy modes behind the existing `LedgerStrategy` interface:
  1. **`tb_write_only` (Primary — Idiomatic):** 1 `createTransfers` call per `/credit` or `/debit`; returns `timestamp` and `balance_after_cents: null`.
  2. **`tb_write_plus_balance` (Parity):** `createTransfers` followed by point-in-time `getAccountBalances` at the returned `timestamp`, returning exact `balance_after_cents` matching MySQL's `201` contract.
- Both native Linux TigerBeetle binary runner (preferred for zero-overhead `O_DIRECT` + `io_uring`) and Docker Compose setup (`ghcr.io/tigerbeetle/tigerbeetle` with `seccomp: unconfined`).
- Dedicated Vitest correctness, linearizability, idempotency, and crash-recovery suite (`tests/tigerbeetle.test.ts`).
- Full k6 benchmark execution reusing `load/s1..s4` unmodified + direct TigerBeetle client microbenchmark (`scripts/bench-direct-tb.ts`) + post-run invariant verifier (`scripts/verify-tb.ts`).
- Comparative report in `RESULTS-TIGERBEETLE.md` referencing MySQL `RESULTS.md`.

### Out of Scope (Phase 2)
- Multi-wallet (`wallet_id`), multi-currency ledgers, or two-phase pending transfers (`TransferFlags.pending` / `post_pending_transfer` / `void_pending_transfer`).
- Hybrid production architecture (syncing TigerBeetle transfers with MySQL/Postgres metadata tables via outbox/CDC — documented only as an architectural note in §12).
- Authentication, TLS, or multi-host 6-node cross-AZ production deployment.
- Custom HTTP request-coalescing batcher inside Hono (we deliberately measure `tigerbeetle-node`'s built-in automatic client batching first; custom application batching is only explored in `bench-direct-tb.ts` Mode B).

---

## 3. Environment, Tooling & Runtime Requirements

Host baseline (already verified):
- **OS:** Linux (required for native `io_uring` + `O_DIRECT`; must verify kernel `>= 5.6` via `uname -r`)
- **Runtime:** Node.js `v26.14.0`, `pnpm`
- **Container Engine:** Docker `29.10.1` (Docker Compose v2)
- **HTTP Framework:** `hono` + `@hono/node-server` + `zod` (shared with MySQL POC)
- **Tests:** `vitest`
- **Load Generator:** `k6` (local or `grafana/k6` Docker container, identical to `PRD.md`)

New Phase 2 dependencies:
- **TigerBeetle Client:** `tigerbeetle-node` pinned with `--save-exact` (e.g., `0.17.x`).
- **TigerBeetle Server:** Exact same version (`0.17.x`) as `tigerbeetle-node` — **server and client versions MUST be pinned identically** to guarantee wire-protocol compatibility (`CreateTransferResult` / `CreateTransferStatus` API).

### 3.1 Execution Runtime: Native Binary (Primary) vs Docker (Secondary)

| Mode | Command / Config | Pros & Caveats |
|---|---|---|
| **Native Linux Binary (Recommended for benchmarks)** | Static `tigerbeetle` binary in `./bin/tigerbeetle` (verified checksum) | Zero container abstraction, direct `io_uring` + `O_DIRECT` against host NVMe/SSD, cleanest apples-to-apples timing. |
| **Docker Compose (`docker-compose.tigerbeetle.yml`)** | Image `ghcr.io/tigerbeetle/tigerbeetle:<pinned>`, `security_opt: ["seccomp:unconfined"]`, `ulimits.memlock: { soft: -1, hard: -1 }`, **host bind mount** `./data/tb:/data` | Reproducible container setup. **Critical:** data file MUST live on a host bind-mounted real filesystem (ext4/xfs/btrfs-nodatacow), NEVER inside Docker's overlayfs (overlayfs rejects `O_DIRECT`). |

**Pre-flight environment checks (run by `scripts/reset-tb.ts` before Phase 2 starts):**
1. Verify Linux kernel `>= 5.6`.
2. Verify `tigerbeetle` server version matches `tigerbeetle-node` version in `package.json`.
3. Verify `O_DIRECT` + `io_uring` work without `--development` on `./data/tb/0_0.tigerbeetle`. If the host filesystem (e.g., encrypted tmpfs/ecryptfs/restricted container) rejects `O_DIRECT` or `RLIMIT_MEMLOCK`, fail loudly unless `TB_ALLOW_DEV_FALLBACK=true` is explicitly set (preventing accidental buffered-I/O benchmarks from masquerading as strict durable runs).

---

## 4. Double-Entry Data Model & Schema Constants

TigerBeetle has a fixed, high-density binary schema (128-byte `Account`, 128-byte `Transfer`). All domain meaning is encoded in deterministic integer IDs, ledger IDs, codes, and flags defined in `src/ledger/tb-constants.ts`:

```ts
export const TB_CLUSTER_ID = 0n;
export const TB_LEDGER_USD = 1;            // Single currency ledger (USD cents)

// Fixed Account IDs (seeded on every clean format)
export const TB_ACCOUNT_TREASURY_ID = 1n;  // External counterparty (funding source & debit sink)
export const TB_ACCOUNT_WALLET_ID   = 2n;  // The single global wallet being measured

// Account Codes (Chart of Accounts classification)
export const TB_ACCOUNT_CODE_TREASURY = 1;
export const TB_ACCOUNT_CODE_WALLET   = 2;

// Transfer Codes (Entry type classification — mirrors MySQL ENUM('opening','credit','debit'))
export const TB_TRANSFER_CODE_OPENING = 1;
export const TB_TRANSFER_CODE_CREDIT  = 2;
export const TB_TRANSFER_CODE_DEBIT   = 3;
```

### 4.1 Account Records (Seeded Once per Fresh Data File)

#### Account 1 — `treasury` (Counterparty)
```ts
{
  id: TB_ACCOUNT_TREASURY_ID,       // 1n
  debits_pending: 0n,
  debits_posted: 0n,
  credits_pending: 0n,
  credits_posted: 0n,
  user_data_128: 0n,
  user_data_64: 0n,
  user_data_32: 0,
  reserved: 0,
  ledger: TB_LEDGER_USD,            // 1
  code: TB_ACCOUNT_CODE_TREASURY,   // 1
  flags: AccountFlags.none,         // No balance constraint; acts as external funding/settlement counterparty
  timestamp: 0n,                    // Assigned by TigerBeetle cluster on creation
}
```

#### Account 2 — `wallet` (Target Measured Wallet)
```ts
{
  id: TB_ACCOUNT_WALLET_ID,         // 2n
  debits_pending: 0n,
  debits_posted: 0n,
  credits_pending: 0n,
  credits_posted: 0n,
  user_data_128: 0n,
  user_data_64: 0n,
  user_data_32: 0,
  reserved: 0,
  ledger: TB_LEDGER_USD,            // 1
  code: TB_ACCOUNT_CODE_WALLET,     // 2
  flags: AccountFlags.debits_must_not_exceed_credits | AccountFlags.history,
  timestamp: 0n,                    // Assigned by TigerBeetle cluster on creation
}
```

**Why these exact flags on `wallet`:**
- **`AccountFlags.debits_must_not_exceed_credits`:** Enforces `debits_pending + debits_posted + transfer.amount <= credits_posted` atomically inside the TigerBeetle state machine before committing any debit. Eliminates all race-condition overdrafts without application locks.
- **`AccountFlags.history`:** Instructs TigerBeetle to persist an `AccountBalance` record (`debits_pending`, `debits_posted`, `credits_pending`, `credits_posted`, `timestamp`) for every transfer touching `wallet`. Enables:
  - Exact point-in-time `balance_after_cents` in `tb_write_plus_balance` mode.
  - Full historical balance chain verification in `scripts/verify-tb.ts`.
  - Running `balance_after_cents` column on `GET /ledger`.
- **Balance formula:** `wallet_balance_cents = wallet.credits_posted - wallet.debits_posted` (guaranteed `>= 0n`).

### 4.2 Transfer Records (Opening, Credit, Debit)

| Operation | `debit_account_id` | `credit_account_id` | `code` | Effect on `wallet` balance |
|---|---|---|---|---|
| **Opening seed** (only if `initial_balance > 0`) | `1n` (`treasury`) | `2n` (`wallet`) | `1` (`OPENING`) | `0 → initial_balance` |
| **`POST /credit`** | `1n` (`treasury`) | `2n` (`wallet`) | `2` (`CREDIT`) | `+amount_cents` |
| **`POST /debit`** | `2n` (`wallet`) | `1n` (`treasury`) | `3` (`DEBIT`) | `-amount_cents` (or `exceeds_credits` → `409`) |

Every transfer payload submitted to `client.createTransfers([transfer])`:
```ts
{
  id: transferId,                   // 128-bit monotonic time-based ID via tigerbeetle-node `id()`
  debit_account_id,                 // 1n (credit/opening) or 2n (debit)
  credit_account_id,                // 2n (credit/opening) or 1n (debit)
  amount: BigInt(amountCents),      // Positive integer cents
  pending_id: 0n,
  user_data_128: 0n,
  user_data_64: 0n,
  user_data_32: 0,
  timeout: 0,
  ledger: TB_LEDGER_USD,            // 1
  code,                             // 1=opening, 2=credit, 3=debit
  flags: TransferFlags.none,
  timestamp: 0n,                    // Assigned by TigerBeetle cluster on commit
}
```

### 4.3 Numeric Precision & JSON Serialization Rules
- Request input validation (Zod) is **identical** to `PRD.md` §5.1: `amount_cents` must be a safe positive JS integer (`1 <= amount_cents <= Number.MAX_SAFE_INTEGER`).
- Balance cap parity: Although TigerBeetle supports 128-bit balances natively (`2^128 - 1`), any `balance_after_cents` returned as a JSON number is asserted `<= BigInt(Number.MAX_SAFE_INTEGER)` (preventing silent JS `Number()` precision loss); for values beyond `2^53 - 1` or 128-bit IDs/64-bit timestamps:
  - `id`: **always serialized as a decimal string** (128-bit unsigned int does not fit in JS `number`).
  - `timestamp`: **always serialized as a decimal string** (64-bit nanoseconds since UNIX epoch exceeds `Number.MAX_SAFE_INTEGER`).
  - `amount_cents` and `balance_after_cents`: serialized as JSON numbers (consistent with MySQL `PRD.md` and k6 assertions).

---

## 5. Transaction Flows, Client Batching & Error Handling

### 5.1 Critical Client Rule: One Shared `tigerbeetle-node` Client (Never Pool)

Unlike `mysql2` (`DB_POOL_SIZE = 250`), TigerBeetle uses **one singleton `Client` instance per Hono process** (`src/tb.ts`):

```ts
export const tbClient = createClient({
  cluster_id: TB_CLUSTER_ID,
  replica_addresses: config.tbAddresses, // e.g. ["3000"] or ["127.0.0.1:3000","127.0.0.1:3001","127.0.0.1:3002"]
});
```

**Why a pool would break TigerBeetle:**
1. Each TigerBeetle client session holds at most 1 in-flight wire request at a time, while **internally queueing and coalescing** all concurrent `Promise` calls (`createTransfers`, `lookupAccounts`, `getAccountBalances`, `getAccountTransfers`) submitted while that wire request is in flight into a single dense batch (up to `8,189` events).
2. Creating 250 clients destroys batching (250 tiny 1-item batches instead of 1 dense 200-item batch) and exhausts TigerBeetle's server-side client session table (`client_sessions_max`, default 64).
3. On process `SIGINT`/`SIGTERM`, the server must await active HTTP requests and call `tbClient.destroy()` cleanly.

### 5.2 Strategy Mode 1: `tb_write_only` (Primary — Idiomatic TigerBeetle)

Measures TigerBeetle's true native single-call write path:

1. Validate `{ amount_cents }` via Zod (before touching TigerBeetle). Reject invalid input with `400`.
2. Generate unique 128-bit transfer ID: `const transferId = id();` (using `tigerbeetle-node`'s monotonic ULID-like `id()` generator — **never** `Math.random()` or random UUIDv4, because time-ordered IDs keep TigerBeetle's LSM-tree primary index append-friendly and maximize write throughput!).
3. Build transfer (`treasury → wallet` for credit; `wallet → treasury` for debit).
4. Execute **single call**: `const [result] = await tbClient.createTransfers([transfer]);`
5. Switch on `result.status` (`CreateTransferStatus` — TigerBeetle `0.17+` 1-to-1 result array):
   - **`CreateTransferStatus.created`:**
     Return `201 Created`:
     ```json
     {
       "id": "21984712983471298347129834712",
       "timestamp": "1796768102345678901",
       "entry_type": "credit",
       "amount_cents": 100,
       "balance_after_cents": null,
       "retries": 0,
       "strategy": "tb_write_only"
     }
     ```
   - **`CreateTransferStatus.exceeds_credits`:**
     Return `409 Conflict` `{ error: "INSUFFICIENT_FUNDS", code: "exceeds_credits" }`.
     *Note:* Unlike MySQL Pattern B (`unique_prev`), this `409` is **strictly linearizable** — evaluated atomically against the true latest balance at the exact moment of serialization. Zero spurious `409`s, zero retries.
   - **`CreateTransferStatus.overflows_credits` | `CreateTransferStatus.overflows_debits`:**
     Return `400 Bad Request` `{ error: "BALANCE_LIMIT_EXCEEDED" }`.
   - **`CreateTransferStatus.exists`:**
     (Reachable only if an explicit client idempotency key is supplied in tests/optional mode; never expected under fresh `id()`.) Handle idempotent replay or return `500` if unexpected collision.
   - **Any other status** (e.g., `debit_account_not_found`, `credit_account_not_found`, `ledger_must_not_be_zero`):
     Log exact `CreateTransferStatus` enum name and return `500 Internal Server Error`.
6. **Client queue saturation / transport error:**
   If `tigerbeetle-node` throws `TooManyRequests` (client internal request queue saturated) or connection error, return `503 Service Unavailable` (`TB_CLIENT_OVERLOADED` / `TB_UNAVAILABLE`) and increment `503` telemetry counters.

### 5.3 Strategy Mode 2: `tb_write_plus_balance` (MySQL Response-Payload Parity)

Quantifies the exact cost of returning the **exact, non-racy `balance_after_cents`** synchronously on every `201` write response (matching MySQL's `201` payload):

1. Execute Steps 1–5 of `tb_write_only`. On `CreateTransferStatus.created`, capture the cluster-assigned `const commitTs = result.timestamp;`.
2. Execute **second call** (which also auto-batches across concurrent Hono requests on the shared client!):
   ```ts
   const balances = await tbClient.getAccountBalances({
     account_id: TB_ACCOUNT_WALLET_ID,
     user_data_128: 0n,
     user_data_64: 0n,
     user_data_32: 0,
     code: 0,
     timestamp_min: commitTs,
     timestamp_max: commitTs,
     limit: 1,
     flags: AccountFilterFlags.debits | AccountFilterFlags.credits,
   });
   ```
3. Compute `balanceAfterCents = Number(balances[0].credits_posted - balances[0].debits_posted)`.
4. Return `201 Created` with `balance_after_cents: balanceAfterCents` (exact point-in-time balance right after *this* transfer, even if 50 other transfers committed 1 microsecond later!).

> **Why NOT call `lookupAccounts([2n])` in Step 2?** Under 200 concurrent VUs, `lookupAccounts` returns the *current* balance (which already includes transfers that committed after yours), violating the per-transfer `balance_after_cents` invariant. Filtering `getAccountBalances` by `[commitTs, commitTs]` guarantees every response returns the exact point-in-time balance for that specific transfer.

### 5.4 Read Endpoints & Health Check

- **`GET /balance`:**
  1. `const [wallet] = await tbClient.lookupAccounts([TB_ACCOUNT_WALLET_ID]);`
  2. If missing → `503`.
  3. Return `200`:
     ```json
     {
       "id": "2",
       "balance_after_cents": 100000000,
       "credits_posted": "100000500",
       "debits_posted": "500",
       "strategy": "tb_write_only"
     }
     ```
- **`GET /ledger?limit=50&before_ts=<optional_ns>`:**
  - `limit`: validated integer `1..500` (default `50`).
  - `before_ts`: optional cursor (`timestamp_max = BigInt(before_ts) - 1n`; defaults to `0n` meaning latest). *(Note: TigerBeetle uses keyset/timestamp cursor pagination rather than SQL `OFFSET`.)*
  - Calls `getAccountTransfers` and `getAccountBalances` in parallel (`Promise.all`) with identical `AccountFilter`:
    ```ts
    {
      account_id: TB_ACCOUNT_WALLET_ID,
      user_data_128: 0n,
      user_data_64: 0n,
      user_data_32: 0,
      code: 0,
      timestamp_min: 0n,
      timestamp_max: beforeTs ? beforeTs - 1n : 0n,
      limit,
      flags: AccountFilterFlags.debits | AccountFilterFlags.credits | AccountFilterFlags.reversed,
    }
    ```
  - Joins transfers and balance snapshots 1-to-1 by `timestamp` to return entries newest-first with exact `entry_type` (`opening`/`credit`/`debit` mapped from `transfer.code`), `amount_cents`, `balance_after_cents`, `id`, and `timestamp`.
- **`GET /health`:**
  - Calls `tbClient.lookupAccounts([TB_ACCOUNT_TREASURY_ID, TB_ACCOUNT_WALLET_ID])`.
  - Verifies both accounts exist, belong to `TB_LEDGER_USD`, and `wallet.flags` includes both `AccountFlags.debits_must_not_exceed_credits` and `AccountFlags.history`.
  - Returns `200` `{ ok: true, engine: "tigerbeetle", strategy, accounts_ok: true }` or `503`.
- **Startup Guard:**
  - At server boot (identical to MySQL's opening-row startup check), Hono verifies both accounts exist with required flags before binding the HTTP port; exits non-zero if unseeded or misconfigured.

### 5.5 Optional Diagnostic Timing (`ENABLE_TIMING=true|false`, default `false`)
When enabled (diagnostic runs only, kept `false` during pure benchmarks):
- Tracks in-flight request counter (`in_flight_at_submit`) to observe live auto-batching concurrency inside Node.
- Returns `timing_ms`:
  - `tb_write_only`: `{ create_transfer_ms, total_ms, in_flight_at_submit }`
  - `tb_write_plus_balance`: `{ create_transfer_ms, balance_lookup_ms, total_ms, in_flight_at_submit }`

---

## 6. Mathematical Invariants & Post-Run Verifier (`scripts/verify-tb.ts`)

After every correctness test and every benchmark cell, `scripts/verify-tb.ts` paginates through **100% of transfers and historical balance snapshots** (chunks of `8,189` ordered ascending via `timestamp_min = lastTs + 1n`) and asserts **all 6 invariants**:

1. **Zero Negative Balance (Entire History):**
   For every `AccountBalance` snapshot `b`: `b.credits_posted >= b.debits_posted`.
2. **Double-Entry Zero-Sum Conservation:**
   Fetch both accounts via `lookupAccounts([1n, 2n])`:
   - `wallet.credits_posted === treasury.debits_posted`
   - `wallet.debits_posted === treasury.credits_posted`
   - `wallet.debits_pending === 0n && wallet.credits_pending === 0n`
3. **Exact Cumulative Totals:**
   - `wallet.credits_posted === Σ(transfer.amount where credit_account_id === 2n)` (includes opening transfer if `initial_balance > 0`).
   - `wallet.debits_posted === Σ(transfer.amount where debit_account_id === 2n)`.
4. **Continuous Point-in-Time Balance Chain (`ORDER BY timestamp ASC`):**
   - `transfers.length === balances.length`.
   - Timestamps are strictly increasing (`transfers[i].timestamp > transfers[i-1].timestamp`) and match 1-to-1 (`transfers[i].timestamp === balances[i].timestamp`).
   - Starting from `running = 0n`: for every index `i`,
     `running += (transfers[i].credit_account_id === 2n ? transfers[i].amount : -transfers[i].amount)`
     and `assert(balances[i].credits_posted - balances[i].debits_posted === running)`.
5. **Final Balance Equals Head Snapshot:**
   - If `balances.length > 0`, `wallet.credits_posted - wallet.debits_posted === last(balances).net_balance`; else `0n`.
6. **Steady-Window HTTP Accounting (Soft Check — Same Rule as `PRD.md` §5.4):**
   - Count transfers with `timestamp > baseline_timestamp` (steady-window writes).
   - Compare against `k6_201_count`. A small positive delta (`tb_steady_writes - k6_201_count`) matching k6 client-timeout-after-commit count is reported as a warning; a negative delta (`tb_steady_writes < k6_201_count`) is a **hard failure** (would imply lost committed writes).

---

## 7. TigerBeetle Configuration, Durability & Clean-Reset Lifecycle

### 7.1 Profiles

| Profile | Command Flags | Memory (`--cache-grid`) | Replicas | Purpose |
|---|---|---|---|---|
| **`strict_direct_io` (Primary)** | `format --cluster=0 --replica=0 --replica-count=1 ./data/tb/0_0.tigerbeetle`<br>`start --addresses=127.0.0.1:3000 --cache-grid=512MiB ./data/tb/0_0.tigerbeetle` | `512MiB` (matches MySQL `innodb_buffer_pool_size=512M`) | `1` | Primary apples-to-apples comparison vs MySQL `strict` (`fsync=1`). Real `O_DIRECT` + `io_uring` disk durability. |
| **`replica_3_cluster` (Optional Stretch)** | Format `0_0`, `0_1`, `0_2` with `--replica-count=3`; start 3 local processes on `--addresses=127.0.0.1:3000,127.0.0.1:3001,127.0.0.1:3002 --cache-grid=256MiB` | `256MiB` × 3 | `3` (VSR quorum) | Quantifies real distributed VSR consensus cost on top of single-node execution. |
| **`dev_buffered` (Fallback Only)** | Same as `strict_direct_io` with `--development` | `512MiB` | `1` | **Only** if host filesystem rejects `O_DIRECT`/`memlock`. Clearly tagged `BUFFERED_DEV_MODE` in results so it is never conflated with MySQL `strict`. |

> **Why no "relaxed durability" TigerBeetle profile:** TigerBeetle intentionally offers no "disable fsync / relax durability" mode. In `RESULTS-TIGERBEETLE.md`, TigerBeetle `strict_direct_io` is compared against **both** MySQL `strict` (fair durability comparison) and MySQL `relaxed` (to test whether strictly durable TigerBeetle beats relaxed non-durable MySQL under contention!).

### 7.2 Clean, Seed & Execution Protocol per Cell (`scripts/run-matrix-tb.sh` + `scripts/reset-tb.ts`)

Because TigerBeetle is strictly immutable (no `TRUNCATE` / `DELETE`) and client sessions bind to a cluster incarnation, **reformatting requires closing/restarting the client cleanly**:

1. **Stop stale processes:** Terminate any leftover Hono server and TigerBeetle replica(s) (enforced via `trap` on exit/error) and verify ports `3000` (TB) and `8080` (Hono) are free.
2. **Clean format (`scripts/reset-tb.ts --initial-balance <cents>`):**
   - Remove `./data/tb/0_0.tigerbeetle` (and `0_1`, `0_2` in 3-replica mode).
   - Run `tigerbeetle format --cluster=0 --replica=0 --replica-count=1 ...` (reclaims 100% of WAL + LSM storage; zero prior-cell residue).
   - Start TigerBeetle replica(s) and poll until port `3000` accepts connections.
3. **Seed accounts & opening float:**
   - Open temporary seed client → `createAccounts([treasury, wallet])` → assert both statuses === `CreateAccountStatus.created`.
   - If `INITIAL_BALANCE_CENTS > 0`: `createTransfers([openingTransfer])` (`treasury → wallet`, `code = 1`, `amount = BigInt(INITIAL_BALANCE_CENTS)`) → assert `CreateTransferStatus.created`.
   - Post-seed verification: `lookupAccounts([1n, 2n])` → assert `wallet.credits_posted === BigInt(INITIAL_BALANCE_CENTS)`, `wallet.debits_posted === 0n`, and transfer count === `(INITIAL_BALANCE_CENTS > 0 ? 1 : 0)`.
   - Call `seedClient.destroy()`.
4. **Start Hono & health check:**
   - Boot Hono with `LEDGER_STRATEGY=tb_write_only|tb_write_plus_balance`, `TB_ADDRESSES=...`.
   - Wait until `GET /health` returns `{ ok: true, engine: "tigerbeetle", accounts_ok: true }`.
5. **Warmup & clean steady-window baseline (scenario-aware — avoids draining S3!):**
   - **S1, S2, S4:** Run `10s` warmup traffic against Hono (warms V8 JIT, HTTP keep-alive sockets, N-API bridge, and TigerBeetle client session). Immediately after warmup, capture **baseline snapshot** (`baseline_timestamp` = latest transfer timestamp, `baseline_transfer_count`, `baseline_credits`, `baseline_debits`) without restarting Hono or TigerBeetle.
   - **S3 (near-zero `10,000`-cent float):** Run a `5s` **read-only warmup** (`GET /health` + `GET /balance` at cell VU count) so Node HTTP parsing, Hono routing, TCP sockets, and the `tigerbeetle-node` N-API session are fully warm **without spending a single cent** of the `10,000`-cent float. Capture `baseline_timestamp` (the opening transfer's timestamp).
6. **Steady measurement (`30s`, or `60s` for hero cells `{1, 25, 100}`):**
   - Run the **exact same k6 script** (`load/s1..s4.js`) from `PRD.md` and save JSON summary.
7. **Post-run invariant verification:**
   - Run `scripts/verify-tb.ts --baseline-ts <baseline_timestamp> --expected-steady-writes <k6_201_count> --initial-balance <cents>`.
   - **Fail the cell immediately if ANY of invariants 1–5 fail.**
8. **Repeats:** Run **3 repeats** (report median) on the primary comparison subset (`strict_direct_io` + `tb_write_only` + VUs `{1, 25, 100}` + `{S1, S2}` = 6 cells × 3 repeats, plus `tb_write_plus_balance` on `{1, 25, 100}` S1 = 3 cells × 3 repeats). All other cells run once.
9. **Final teardown:** Cleanly stop Hono (`SIGTERM` → `tbClient.destroy()`), then stop TigerBeetle (`SIGTERM`).

---

## 8. Correctness, Linearizability & Durability Test Suite (`tests/tigerbeetle.test.ts`)

All 9 tests run via Vitest against a real local TigerBeetle replica before any benchmark runs. **No benchmark executes until all 9 tests pass.**

1. **Account flags & zero-balance debit rejection:**
   Seed `initial_balance = 0` → `POST /debit { amount_cents: 1 }` returns `409` (`exceeds_credits`); wallet `debits_posted === 0n`; `getAccountTransfers` returns `0` entries.
2. **3-writer concurrent credit chain (analog to MySQL locking proofs):**
   Seed `1000` → fire 3 simultaneous credits (`+500`, `+300`, `+200`) → all 3 return `201` with `retries: 0`, strictly monotonic timestamps, final balance `2000`, and `getAccountBalances` contains the exact step-by-step chain summing from `1000 → 2000` with zero gaps.
3. **200-way parallel hammer (50/50 mixed):**
   Seed `100,000,000` → fire 100 concurrent credits + 100 concurrent debits of `100` → **all 200 return `201`** (zero `409`s, zero `503`s, zero retries), final balance === `100,000,000`, `verify-tb.ts` passes all 6 invariants.
4. **Last-dollar overdraft race (strict linearizability proof):**
   Seed `1000` → fire 100 concurrent debits of `300` → **exact 3 return `201`**, **exact 97 return `409`**, **zero `503`s / `500`s**, final balance === `100`, `MIN(historical_balance) === 100`.
5. **Genesis race (empty wallet):**
   Seed `0` (no opening transfer) → fire 100 concurrent credits of `100` → all 100 succeed, final balance === `10,000`, unbroken `AccountBalance` history from transfer #1.
6. **Exact point-in-time balance parity (`tb_write_plus_balance`):**
   Seed `0`, run server in `tb_write_plus_balance` mode → fire 50 concurrent credits of `100` → collect all 50 returned `balance_after_cents` values, sort ascending, assert exact equality with `[100, 200, 300, ..., 5000]` (proves zero duplicate or racy `balance_after` values under concurrency).
7. **Idempotency (`exists`) & transient-error new-ID rule (`exceeds_credits`):**
   - Submit transfer with explicit `id = X` (`+500`) → `CreateTransferStatus.created`. Re-submit identical transfer with same `id = X` → `CreateTransferStatus.exists`; wallet balance increases only once (`500`, not `1000`).
   - Submit debit (`1000` > `500`) with `id = Y` → `CreateTransferStatus.exceeds_credits`. Credit `1000` (balance now `1500`). Re-submit debit using a **new** `id = Z` → `CreateTransferStatus.created` (balance `500`), confirming our service always generates a fresh `id()` per HTTP attempt and never reuses failed IDs.
8. **Double-entry zero-sum conservation:**
   After mixed credits, debits, and rejected `409` debits, assert `wallet.credits_posted === treasury.debits_posted` and `wallet.debits_posted === treasury.credits_posted`.
9. **Restart durability check:**
   Commit 50 mixed transfers → gracefully stop TigerBeetle & Hono → restart TigerBeetle on the **same** `0_0.tigerbeetle` file (no reformat) → restart Hono → assert `GET /balance`, `GET /ledger`, and `verify-tb.ts` match pre-shutdown state 100%.

---

## 9. Load Test & Benchmark Plan (Apples-to-Apples with MySQL `PRD.md`)

### 9.1 Reused HTTP Scenarios (Unmodified `load/s1..s4.js`)

| ID | Scenario | Mix | Starting Float | Identical to `PRD.md`? |
|---|---|---|---|---|
| **S1** | Credit-only saturation ramp | 100% `POST /credit` (`100` cents) | `0` | 100% identical script |
| **S2** | Balanced mixed hot ledger | 50% credit / 50% debit (`100` cents) | `100,000,000` cents | 100% identical script |
| **S3** | Near-zero debit contention | 100% `POST /debit` (`100` cents) | `10,000` cents (100 wins) | 100% identical script |
| **S4** | Read + Write mixed | 80% `GET /balance`, 20% credit/debit | `100,000,000` cents | 100% identical script |

### 9.2 Benchmark Matrix

1. **Primary HTTP Matrix (`strict_direct_io`, `replica-count=1`):**
   - **Strategies:** `tb_write_only` (full matrix) + `tb_write_plus_balance` (subset: S1 & S2 at VUs `{1, 25, 100, 200}`)
   - **VUs:** `{1, 10, 25, 50, 100, 200}` (matches `PRD.md` exactly) + **`500` VU extension** on S1 (`tb_write_only`) to find where Hono/Node HTTP saturates.
   - **Scenarios:** S1 & S2 across full VU sweep; S3 & S4 at VUs `{25, 100}` (same as MySQL comparison points).
2. **Optional Consensus Stretch (`replica_3_cluster`, `tb_write_only`):**
   - S1 at VUs `{1, 25, 100}` across 3 local VSR replicas (`127.0.0.1:3000,3001,3002`) to measure distributed quorum overhead.
3. **Direct-Client Microbenchmark (`scripts/bench-direct-tb.ts` — No HTTP / No Hono):**
   - **Mode A — Concurrent Auto-Batching (comparable to MySQL `bench-direct-db.ts`):** `{1, 25, 100, 200, 1000}` concurrent async workers calling `tbClient.createTransfers([singleTransfer])` on 1 shared client. Quantifies pure Node → TigerBeetle throughput without Hono HTTP/JSON overhead.
   - **Mode B — Explicit Client Batching (hardware ceiling):** Single loop submitting explicit arrays of `batch_size = {1, 100, 1000, 8189}` transfers per `createTransfers(batch)` call for `30s`. Measures TigerBeetle's true local storage/CPU ceiling (typically 100k–1M+ transfers/sec on NVMe).

### 9.3 Metrics Collected per Cell & Cross-Engine Report (`RESULTS-TIGERBEETLE.md`)

**Per-cell metrics:**
- Throughput (`tx/s` of successful `201` writes; plus `reads/s` in S4)
- Latency (`p50`, `p95`, `p99`, `max` ms) **split by HTTP status class (`201` vs `409` vs `503`)**
- Error counts (`409`, `503`, `500`), retries (expected `0` across all TigerBeetle runs)
- Diagnostic run (`ENABLE_TIMING=true` at 1 VU and 100 VUs): `create_transfer_ms`, `balance_lookup_ms`, mean/p99 `in_flight_at_submit` (proxy for effective batch coalescing)
- Host CPU % split (Hono Node process vs `tigerbeetle` single-core process — directly reveals whether Node HTTP or TigerBeetle is the bottleneck!)
- Storage file size & `scripts/verify-tb.ts` pass/fail + verified chain length

**Side-by-side summary table template in `RESULTS-TIGERBEETLE.md`:**
Compares at `{1, 25, 100, 200}` VUs (S1 & S2):
- MySQL `opening_lock` (`strict` & `relaxed`) — imported from `RESULTS.md`
- MySQL `unique_prev` (`strict` & `relaxed`) — imported from `RESULTS.md`
- TigerBeetle `tb_write_only` (`strict_direct_io`, 1-replica & optional 3-replica)
- TigerBeetle `tb_write_plus_balance` (`strict_direct_io`, 1-replica)
- Direct-DB (no HTTP): MySQL `opening_lock` vs MySQL `unique_prev` vs TigerBeetle Auto-Batch vs TigerBeetle Explicit-Batch (`8,189`)

### 9.4 Hypotheses to Verify (Not Assume)
1. **At 1 VU (zero concurrency, strict durable):** TigerBeetle `tb_write_only` latency should be in the same ballpark as MySQL `strict` (both bounded by 1 local disk sync per request), potentially faster due to `O_DIRECT` + `io_uring` + zero SQL parsing/planning.
2. **At 25–200 VUs (high contention, strict durable):** TigerBeetle should **scale upward with concurrency** instead of hitting a flat serial ceiling (MySQL `opening_lock`) or degrading into `1062` retry storms (MySQL `unique_prev`), because auto-batching amortizes 1 fsync across all concurrent in-flight requests.
3. **HTTP bottleneck inversion:** At 100–500 VUs over HTTP, Hono/Node.js single-thread JSON/HTTP processing will likely hit ~100% CPU while the `tigerbeetle` process remains mostly idle — proven directly by comparing HTTP S1 against `bench-direct-tb.ts` and process CPU splits.
4. **Synchronous `balance_after` tax (`tb_write_plus_balance`):** Adds 1 extra batched round-trip to every `201` write (increasing p50/p99 latency and halving peak HTTP throughput vs `tb_write_only`), while still preserving exact point-in-time balance chains and significantly outperforming MySQL `strict` at high VUs.
5. **S3 near-zero debit burst:** Rejection (`409`) throughput should be dramatically higher than MySQL Pattern A (no lock queue) and strictly linearizable unlike MySQL Pattern B (zero stale-read spurious `409`s, zero burned IDs).

---

## 10. Proposed Additive File Layout (Zero Churn to MySQL Files)

```text
poc-trx/
├── PRD.md                              # Phase 1 MySQL PRD (unchanged)
├── PRD-TIGERBEETLE.md                  # This deferred Phase 2 PRD
├── RESULTS.md                          # Phase 1 MySQL results (unchanged)
├── RESULTS-TIGERBEETLE.md              # Phase 2 TigerBeetle + cross-engine comparison
├── docker-compose.tigerbeetle.yml      # Optional Dockerized TB (seccomp=unconfined + bind mount)
├── bin/                                # Gitignored native tigerbeetle binary (optional, preferred on Linux)
├── data/tb/                            # Gitignored formatted 0_0.tigerbeetle file(s)
├── src/
│   ├── tb.ts                           # Singleton tigerbeetle-node client + graceful destroy
│   └── ledger/
│       ├── tb-constants.ts             # Cluster/ledger/account IDs, codes, flags
│       ├── tigerbeetle.ts              # Implements LedgerStrategy (tb_write_only & tb_write_plus_balance)
│       └── index.ts                    # Extended factory switch: opening_lock | unique_prev | tb_write_only | tb_write_plus_balance
├── scripts/
│   ├── install-tb.sh                   # Downloads pinned native tigerbeetle Linux binary + verifies version
│   ├── reset-tb.ts                     # Stop → remove data file → format → start → seed accounts + opening transfer
│   ├── verify-tb.ts                    # Full-history 6-invariant verifier + steady-window delta check
│   ├── bench-direct-tb.ts              # Direct Node → TB microbenchmark (Mode A auto-batch + Mode B explicit batch)
│   └── run-matrix-tb.sh                # Automated Phase 2 matrix runner -> JSON/CSV + RESULTS-TIGERBEETLE.md
└── tests/
    └── tigerbeetle.test.ts             # All 9 correctness, linearizability, idempotency & durability tests
```

---

## 11. Implementation Roadmap (Deferred Phase 2)

| Step | Deliverable | Exit Criteria | Est. Effort |
|---|---|---|---|
| **2.1** | `install-tb.sh`, `docker-compose.tigerbeetle.yml`, `tigerbeetle-node` pinned install, `tb-constants.ts`, `reset-tb.ts`, `verify-tb.ts` | Pinned TB server starts in `strict_direct_io`; `reset-tb.ts` formats + seeds cleanly; `verify-tb.ts` passes | ~15 min |
| **2.2** | `src/tb.ts`, `src/ledger/tigerbeetle.ts` (`tb_write_only` & `tb_write_plus_balance`), wire into `src/ledger/index.ts` & `/health` | All 5 Hono endpoints work identically under both TB strategies | ~20 min |
| **2.3** | `tests/tigerbeetle.test.ts` (all 9 tests) | 9/9 Vitest tests green on real TigerBeetle `strict_direct_io` | ~25 min |
| **2.4** | `scripts/bench-direct-tb.ts` + `scripts/run-matrix-tb.sh` | Smoke cell runs unmodified `load/s1-credit-ramp.js` and passes `verify-tb.ts` | ~20 min |
| **2.5** | Execute full Phase 2 matrix + direct benchmarks + write `RESULTS-TIGERBEETLE.md` | All cells verified; cross-engine comparison vs `RESULTS.md` complete | ~45–60 min |

**Total Phase 2 estimate:** ~2 to 2.5 hours once un-deferred.

---

## 12. Production Deployment Note & Acceptance Criteria

### Production Context (Beyond This Single-Wallet POC)
Because TigerBeetle intentionally omits SQL, strings, and arbitrary metadata, production systems typically pair **MySQL/Postgres (system of record for users, invoices, descriptions, auth)** with **TigerBeetle (system of record for balances and money movement)**:
1. Persist business record + deterministic 128-bit `transfer_id` in MySQL/Postgres (`status = 'pending'`).
2. Submit transfer to TigerBeetle using that `transfer_id` (retries are safely idempotent via `CreateTransferStatus.exists`).
3. Mark business record `'posted'` or `'rejected'` based on `CreateTransferStatus`.

### Phase 2 Acceptance Criteria
1. All 9 tests in `tests/tigerbeetle.test.ts` pass against real TigerBeetle `strict_direct_io` (zero skipped tests).
2. Zero regressions in Phase 1 MySQL tests (`locking-proofs.test.ts` and `concurrency.test.ts`).
3. Every benchmark cell in `RESULTS-TIGERBEETLE.md` passes `scripts/verify-tb.ts` (invariants 1–5 hard-pass; invariant 6 reported).
4. `RESULTS-TIGERBEETLE.md` documents exact TigerBeetle/client version, I/O mode (`strict_direct_io` vs fallback), Node vs TigerBeetle CPU split, `tb_write_only` vs `tb_write_plus_balance` delta, HTTP vs direct-client auto-batch vs explicit-batch numbers, and direct apples-to-apples comparison tables against MySQL `RESULTS.md`.
