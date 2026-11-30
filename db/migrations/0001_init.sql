CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);

CREATE TABLE clouds (
  id           INTEGER PRIMARY KEY,
  slug         TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  url          TEXT NOT NULL UNIQUE,
  description  TEXT NOT NULL,
  score        INTEGER NOT NULL CHECK (score IN (2, 3)),
  unverified   INTEGER NOT NULL DEFAULT 0 CHECK (unverified IN (0, 1)),
  category     TEXT NOT NULL,            -- one of scripts/lib/taxonomy.py CATEGORIES
  date_added   TEXT,                     -- YYYY-MM-DD
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  updated_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE TABLE cloud_tags (
  cloud_id INTEGER NOT NULL REFERENCES clouds(id) ON DELETE CASCADE,
  tag      TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (cloud_id, tag)
);
CREATE TABLE profiles (
  cloud_id      INTEGER PRIMARY KEY REFERENCES clouds(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','reviewed')),
  tagline       TEXT, headquarters TEXT, founded_year INTEGER,
  pricing_model TEXT CHECK (pricing_model IN ('hourly','monthly','usage-based','subscription','mixed')),
  open_source   INTEGER, logo TEXT,
  regions       TEXT NOT NULL DEFAULT '[]',  -- JSON array
  services      TEXT NOT NULL DEFAULT '[]',  -- JSON array
  socials       TEXT NOT NULL DEFAULT '{}',  -- JSON object {x, linkedin, github, website}
  body_md       TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE TABLE profile_updates (
  id INTEGER PRIMARY KEY, cloud_id INTEGER NOT NULL REFERENCES clouds(id) ON DELETE CASCADE,
  date TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, url TEXT
);
CREATE TABLE watchlist (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL UNIQUE, category TEXT NOT NULL,
  date_added TEXT NOT NULL, reason_not_qualifying TEXT NOT NULL, criteria_need TEXT NOT NULL,
  last_reviewed TEXT NOT NULL
);
CREATE TABLE submissions (
  id INTEGER PRIMARY KEY,
  issue_number INTEGER,                 -- NULL for form submissions (phase 2, db-native intake)
  url          TEXT NOT NULL,
  name         TEXT,
  score        INTEGER,                 -- 0..3, NULL if evaluation failed
  criteria     TEXT NOT NULL DEFAULT '{}', -- JSON {pricing, self_service, sla}: bool
  category     TEXT, tags TEXT NOT NULL DEFAULT '[]',
  decision     TEXT NOT NULL DEFAULT 'pending'
               CHECK (decision IN ('pending','approved','rejected','duplicate','watchlisted')),
  report_md    TEXT,
  evaluated_at TEXT NOT NULL,
  decided_at   TEXT,
  cloud_id     INTEGER REFERENCES clouds(id) ON DELETE SET NULL,
  UNIQUE (issue_number, url)
);
CREATE INDEX idx_clouds_category ON clouds(category);
CREATE INDEX idx_submissions_url ON submissions(url);
