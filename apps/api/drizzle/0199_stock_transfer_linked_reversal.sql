ALTER TABLE stock_transfers ADD COLUMN reversal_of_transfer_id integer,
  ADD CONSTRAINT stock_transfers_reversal_business_fk FOREIGN KEY (reversal_of_transfer_id, business_id)
    REFERENCES stock_transfers (id, business_id),
  ADD CONSTRAINT stock_transfers_reversal_self_check CHECK (reversal_of_transfer_id <> id);
--> statement-breakpoint
CREATE INDEX stock_transfers_reversal_idx ON stock_transfers (business_id, reversal_of_transfer_id)
  WHERE reversal_of_transfer_id IS NOT NULL;
