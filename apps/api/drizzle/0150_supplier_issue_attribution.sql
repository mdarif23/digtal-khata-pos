ALTER TABLE supplier_issues ADD COLUMN cause varchar(16) NOT NULL DEFAULT 'undetermined'
  CONSTRAINT supplier_issues_cause_check CHECK (cause IN ('undetermined','supplier','internal','shared','external'));
--> statement-breakpoint
ALTER TABLE supplier_issue_events ADD COLUMN cause varchar(16) NOT NULL DEFAULT 'undetermined'
  CONSTRAINT supplier_issue_events_cause_check CHECK (cause IN ('undetermined','supplier','internal','shared','external'));
