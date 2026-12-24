CREATE TABLE loan_financing_schedules (
  business_id integer NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  loan_id integer NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  reference varchar(120) NOT NULL CHECK (length(trim(reference)) > 0),
  installments jsonb NOT NULL CHECK (CASE WHEN jsonb_typeof(installments) = 'array' THEN jsonb_array_length(installments) BETWEEN 1 AND 240 ELSE false END),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, loan_id),
  FOREIGN KEY (loan_id, business_id) REFERENCES business_loans(id, business_id) ON DELETE CASCADE
);
