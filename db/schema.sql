-- Pattern A: pessimistic opening-row lock. Current balance = last row's balance_after_cents.
CREATE TABLE IF NOT EXISTS ledger_opening (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  entry_type          ENUM('opening', 'credit', 'debit') NOT NULL,
  amount_cents        BIGINT UNSIGNED NOT NULL DEFAULT 0,
  balance_after_cents BIGINT NOT NULL,
  created_at          DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  KEY idx_opening_entry_type_id (entry_type, id),
  CONSTRAINT chk_opening_balance_nonneg CHECK (balance_after_cents >= 0),
  CONSTRAINT chk_opening_balance_safe CHECK (balance_after_cents <= 9007199254740991),
  CONSTRAINT chk_opening_amount_rule CHECK (
    (entry_type = 'opening' AND amount_cents = 0) OR
    (entry_type IN ('credit', 'debit') AND amount_cents > 0)
  )
) ENGINE=InnoDB;

-- Pattern B: optimistic UNIQUE(prev_id) chain. prev_id = 0 sentinel on the genesis row
-- (NOT NULL UNIQUE, so MySQL's multi-NULL allowance cannot create a second genesis row).
CREATE TABLE IF NOT EXISTS ledger_unique_prev (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  prev_id             BIGINT UNSIGNED NOT NULL,
  entry_type          ENUM('opening', 'credit', 'debit') NOT NULL,
  amount_cents        BIGINT UNSIGNED NOT NULL DEFAULT 0,
  balance_after_cents BIGINT NOT NULL,
  created_at          DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (id),
  UNIQUE KEY uq_prev_id (prev_id),
  CONSTRAINT chk_unique_prev_balance_nonneg CHECK (balance_after_cents >= 0),
  CONSTRAINT chk_unique_prev_balance_safe CHECK (balance_after_cents <= 9007199254740991),
  CONSTRAINT chk_unique_prev_amount_rule CHECK (
    (entry_type = 'opening' AND prev_id = 0 AND amount_cents = 0) OR
    (entry_type IN ('credit', 'debit') AND prev_id > 0 AND amount_cents > 0)
  )
) ENGINE=InnoDB;
