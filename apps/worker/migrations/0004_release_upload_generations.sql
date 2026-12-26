-- A release retains its database ID. Its public ID also identifies the current upload generation.
-- Existing records keep their original IDs. Old drafts must register again before completing.
ALTER TABLE releases ADD COLUMN public_id TEXT;
ALTER TABLE releases ADD COLUMN draft_fingerprint TEXT;
ALTER TABLE release_assets ADD COLUMN expected_sha256 TEXT;
