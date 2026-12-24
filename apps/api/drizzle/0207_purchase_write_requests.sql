CREATE TABLE purchase_write_requests (
  business_id integer NOT NULL,
  operation varchar(16) NOT NULL,
  request_key uuid NOT NULL,
  request_hash varchar(64) NOT NULL,
  purchase_id integer NOT NULL,
  response_snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT purchase_write_requests_pk PRIMARY KEY (business_id, operation, request_key),
  CONSTRAINT purchase_write_requests_operation_check CHECK (operation IN ('create', 'receive')),
  CONSTRAINT purchase_write_requests_purchase_fk FOREIGN KEY (purchase_id, business_id)
    REFERENCES purchases (id, business_id)
);
