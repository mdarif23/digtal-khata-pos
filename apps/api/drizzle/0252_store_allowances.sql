-- Existing fixed instructions and proofs remain byte-compatible.
ALTER TABLE store_work DROP CONSTRAINT store_work_kind_check,
  ADD CONSTRAINT store_work_kind_check CHECK (kind IN
    ('collection','supplier','expense','purchase','transfer','damage','spend','order','count','dispatch'));
ALTER TABLE store_decisions ADD COLUMN instruction jsonb,
  ADD CONSTRAINT store_decision_instruction CHECK (instruction IS NULL OR
    (action='completed' AND jsonb_typeof(instruction)='object' AND octet_length(instruction::text)<=95000));
