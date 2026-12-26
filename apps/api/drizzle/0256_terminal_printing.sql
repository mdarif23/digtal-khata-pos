ALTER TYPE hardware_command_type ADD VALUE IF NOT EXISTS 'print_receipt';
--> statement-breakpoint
ALTER TYPE hardware_command_type ADD VALUE IF NOT EXISTS 'print_label';
--> statement-breakpoint
-- One ephemeral bitmap per print. The first claim removes its contents.
CREATE TABLE hardware_print_jobs (
  command_id integer PRIMARY KEY,
  business_id integer NOT NULL,
  request_key text NOT NULL,
  fingerprint text NOT NULL,
  bitmap text,
  copies integer NOT NULL CHECK (copies BETWEEN 1 AND 50),
  UNIQUE (business_id, request_key),
  FOREIGN KEY (command_id, business_id) REFERENCES hardware_commands(id,business_id) ON DELETE CASCADE
);
