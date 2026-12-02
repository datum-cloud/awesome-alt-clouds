-- Small key/value settings written by the server for the Python jobs to read.
-- `intake_runner` ('server' | 'actions'): which path runs intake. In 'server' mode the
-- Actions jobs exit without work, so exactly one runner is ever live.
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
