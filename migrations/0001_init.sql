CREATE TABLE IF NOT EXISTS results (
  period TEXT PRIMARY KEY,
  number INTEGER NOT NULL CHECK(number BETWEEN 0 AND 9),
  source_timestamp TEXT,
  event_ts_ms INTEGER NOT NULL,
  time_basis TEXT NOT NULL DEFAULT 'observed',
  observed_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'live',
  raw_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_results_event_time ON results(event_ts_ms);

CREATE TABLE IF NOT EXISTS predictions (
  period TEXT PRIMARY KEY,
  predicted_size TEXT NOT NULL CHECK(predicted_size IN ('BIG','SMALL')),
  digit1 INTEGER NOT NULL,
  digit2 INTEGER NOT NULL,
  signal_score INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  actual_number INTEGER,
  settled_at TEXT,
  size_hit INTEGER,
  jackpot INTEGER,
  strategy_votes TEXT
);
CREATE INDEX IF NOT EXISTS idx_predictions_created ON predictions(created_at);

CREATE TABLE IF NOT EXISTS app_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
