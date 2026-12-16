-- Graduation evaluation output: the evaluator's suggestion (name/description/category/tags,
-- same shape as submissions.suggested) and when it last ran. Additive; existing rows get
-- the defaults.
ALTER TABLE graduation_requests ADD COLUMN suggested TEXT NOT NULL DEFAULT '{}';
ALTER TABLE graduation_requests ADD COLUMN evaluated_at TEXT;
