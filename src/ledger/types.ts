export type TxnType = "credit" | "debit";
export type EntryType = "opening" | TxnType;

export interface LedgerEntry {
  id: number;
  prev_id?: number;
  entry_type: EntryType;
  amount_cents: number;
  balance_after_cents: number;
  created_at?: string;
}

export interface ApplyResult {
  id: number;
  prev_id?: number;
  entry_type: TxnType;
  amount_cents: number;
  balance_after_cents: number;
  retries: number;
  timing_ms?: Record<string, number>;
}

export interface BalanceResult {
  id: number;
  balance_after_cents: number;
}

export interface LedgerStrategy {
  readonly name: string;
  apply(type: TxnType, amountCents: number): Promise<ApplyResult>;
  getBalance(): Promise<BalanceResult>;
  list(limit: number, offset: number): Promise<LedgerEntry[]>;
  verifyGenesis(): Promise<void>;
  ping(): Promise<void>;
}

export class LedgerError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = "LedgerError";
  }
}

export class InsufficientFundsError extends LedgerError {
  constructor() {
    super("Insufficient funds", 409, "INSUFFICIENT_FUNDS");
    this.name = "InsufficientFundsError";
  }
}

export class GenesisMissingError extends LedgerError {
  constructor(detail: string) {
    super(`Genesis state invalid: ${detail}`, 503, "GENESIS_INVALID");
    this.name = "GenesisMissingError";
  }
}

export class LockContentionError extends LedgerError {
  constructor(code: string, message: string) {
    super(message, 503, code);
    this.name = "LockContentionError";
  }
}

export class BalanceLimitError extends LedgerError {
  constructor() {
    super("Resulting balance would exceed the safe-integer limit", 400, "BALANCE_LIMIT_EXCEEDED");
    this.name = "BalanceLimitError";
  }
}

/** Validate a computed balance before it is written. Shared by both patterns. */
export function assertBalanceComputable(nextBalance: number): void {
  if (!Number.isSafeInteger(nextBalance)) throw new BalanceLimitError();
}
