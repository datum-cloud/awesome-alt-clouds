-- Phase 2: DB-native intake. `submissions.decision` is kept (legacy, phase-1 code
-- still writes it); `status` is the new source of truth for the intake state machine.
CREATE TABLE submission_batches (
  id INTEGER PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  notes TEXT,
  source TEXT NOT NULL CHECK (source IN ('form','issue-import')),
  ip_hash TEXT,
  created_at TEXT NOT NULL
);
ALTER TABLE submissions ADD COLUMN batch_id INTEGER REFERENCES submission_batches(id);
ALTER TABLE submissions ADD COLUMN status TEXT NOT NULL DEFAULT 'evaluated';
ALTER TABLE submissions ADD COLUMN reject_reason TEXT;
ALTER TABLE submissions ADD COLUMN suggested TEXT NOT NULL DEFAULT '{}';
ALTER TABLE submissions ADD COLUMN overrides TEXT NOT NULL DEFAULT '{}';
ALTER TABLE submissions ADD COLUMN last_error TEXT;
ALTER TABLE submissions ADD COLUMN status_changed_at TEXT;
UPDATE submissions SET status = CASE decision WHEN 'pending' THEN 'evaluated' ELSE decision END;
CREATE INDEX idx_submissions_status ON submissions(status, status_changed_at);

CREATE TABLE graduation_requests (
  id INTEGER PRIMARY KEY,
  cloud_id INTEGER NOT NULL REFERENCES clouds(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  reason TEXT, evidence TEXT,
  source TEXT NOT NULL CHECK (source IN ('form','extension','issue-import')),
  status TEXT NOT NULL DEFAULT 'queued',
  score INTEGER, criteria TEXT NOT NULL DEFAULT '{}', report_md TEXT,
  target_category TEXT, reject_reason TEXT, last_error TEXT,
  ip_hash TEXT, created_at TEXT NOT NULL, status_changed_at TEXT
);

CREATE TABLE watchlist_evidence (
  id INTEGER PRIMARY KEY,
  watchlist_id INTEGER NOT NULL REFERENCES watchlist(id) ON DELETE CASCADE,
  evidence_url TEXT, note TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','accepted','dismissed')),
  ip_hash TEXT, created_at TEXT NOT NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL, target_id INTEGER NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_log_target ON audit_log(target_type, target_id);

CREATE TABLE rate_limits (
  key TEXT NOT NULL, window_start TEXT NOT NULL, count INTEGER NOT NULL,
  PRIMARY KEY (key, window_start)
);
