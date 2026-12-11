ALTER TABLE commission_entries ADD COLUMN legacy_journal_id integer REFERENCES journal_entries(id);
CREATE UNIQUE INDEX commission_entries_legacy_journal_uq ON commission_entries (business_id, legacy_journal_id) WHERE legacy_journal_id IS NOT NULL;
ALTER TABLE commission_settlements ADD COLUMN recovered_amount numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE commission_settlements ADD CONSTRAINT commission_settlements_recovered_check CHECK (recovered_amount >= 0 AND recovered_amount <= amount);
CREATE TABLE commission_recovery_receipts (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses(id),
  settlement_id integer NOT NULL REFERENCES commission_settlements(id),
  client_key uuid NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  reference varchar(120) NOT NULL,
  reason text NOT NULL,
  recorded_by integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, client_key),
  UNIQUE (business_id, settlement_id, reference)
);
