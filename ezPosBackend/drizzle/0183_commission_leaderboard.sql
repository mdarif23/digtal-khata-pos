ALTER TABLE businesses ADD COLUMN commission_leaderboard_metric varchar(16) NOT NULL DEFAULT 'disabled'
  CHECK (commission_leaderboard_metric IN ('disabled', 'transactions', 'revenue'));
