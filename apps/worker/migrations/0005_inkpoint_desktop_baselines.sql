-- Imported Inkpoint desktop snapshots share the version namespace and withdrawal tombstones.
ALTER TABLE releases ADD COLUMN is_legacy_baseline INTEGER NOT NULL DEFAULT 0;
ALTER TABLE release_assets ADD COLUMN object_version TEXT;
