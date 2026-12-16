-- A maintainer can unpublish a listed cloud (and publish it again) from the admin console.
-- Hidden clouds keep their row, tags and profile but are left out of every public view
-- (site, /clouds.json, /llms*.txt, README.md); duplicate checks still see them.
ALTER TABLE clouds ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1));
