CREATE TABLE "steadfast_cod_refund_follow_ups" (
  "line_id" integer PRIMARY KEY,
  "business_id" integer NOT NULL,
  "assignee_user_id" integer REFERENCES "users" ("id") ON DELETE SET NULL,
  "next_follow_up_date" date,
  "version" integer NOT NULL CHECK ("version" > 0),
  CONSTRAINT "steadfast_cod_follow_up_id_business_uq" UNIQUE ("line_id", "business_id"),
  CONSTRAINT "steadfast_cod_follow_up_line_fk" FOREIGN KEY ("line_id", "business_id")
    REFERENCES "sslcommerz_settlement_lines" ("id", "business_id")
);

CREATE TABLE "steadfast_cod_refund_follow_up_notes" (
  "id" serial PRIMARY KEY,
  "line_id" integer NOT NULL,
  "business_id" integer NOT NULL,
  "author_user_id" integer REFERENCES "users" ("id") ON DELETE SET NULL,
  "note" varchar(2000) NOT NULL CHECK (length(trim("note")) > 0),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "steadfast_cod_follow_up_note_line_fk" FOREIGN KEY ("line_id", "business_id")
    REFERENCES "steadfast_cod_refund_follow_ups" ("line_id", "business_id")
);

CREATE INDEX "steadfast_cod_follow_up_notes_idx"
  ON "steadfast_cod_refund_follow_up_notes" ("business_id", "line_id", "id" DESC);
