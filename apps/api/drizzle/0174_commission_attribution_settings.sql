ALTER TABLE businesses ADD COLUMN commission_attribution_mode varchar(24) NOT NULL DEFAULT 'selected_optional',
  ADD CONSTRAINT businesses_commission_attribution_mode_ck
    CHECK (commission_attribution_mode IN ('selected_optional','selected_required','cashier','disabled'));
