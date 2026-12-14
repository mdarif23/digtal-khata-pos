CREATE TABLE "cash_forecast_snapshots" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL REFERENCES "businesses" ("id"),
  "request_id" uuid NOT NULL,
  "created_by" integer NOT NULL REFERENCES "users" ("id"),
  "cutoff_at" timestamptz NOT NULL,
  "origin_date" date NOT NULL,
  "horizon" varchar(4) NOT NULL,
  "model_version" varchar(30) NOT NULL,
  "forecast" jsonb NOT NULL,
  CONSTRAINT "cash_forecast_snapshots_request_uq" UNIQUE ("business_id", "request_id"),
  CONSTRAINT "cash_forecast_snapshots_horizon_ck" CHECK ("horizon" IN ('7','14','30','60','90','180','12m')),
  CONSTRAINT "cash_forecast_snapshots_payload_ck" CHECK (jsonb_typeof("forecast") = 'object')
);
--> statement-breakpoint
CREATE INDEX "cash_forecast_snapshots_business_origin_idx" ON "cash_forecast_snapshots" ("business_id", "origin_date" DESC, "id" DESC);
