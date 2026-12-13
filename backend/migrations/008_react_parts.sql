-- reacts.parts: the files of one react version, by part name. Shape:
--   { "<part>": { "media_id": text, "sha256": text, "bytes": int } }
-- with part one of idle, hover, center, around, effect, activate. One JSON column, no join.
-- The GIN index answers "is this media a part of a react?" with a containment query.
-- Backfill covers custom reacts only (owner_id set): still_media_id -> idle, media_id -> center,
-- with sha256 and size copied from the media rows. Builtin rows keep {} until the loader fills them.
-- Safe to run again: IF NOT EXISTS, and the backfill only touches rows whose parts is still {}.
ALTER TABLE reacts ADD COLUMN IF NOT EXISTS parts jsonb NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS reacts_parts ON reacts USING gin (parts jsonb_path_ops);

UPDATE reacts r
SET parts = COALESCE(
        (SELECT jsonb_build_object('idle', jsonb_build_object('media_id', m.id::text, 'sha256', m.sha256, 'bytes', m.size))
           FROM media m WHERE m.id = r.still_media_id), '{}'::jsonb)
    || COALESCE(
        (SELECT jsonb_build_object('center', jsonb_build_object('media_id', m.id::text, 'sha256', m.sha256, 'bytes', m.size))
           FROM media m WHERE m.id = r.media_id), '{}'::jsonb)
WHERE r.owner_id IS NOT NULL AND r.parts = '{}'::jsonb;
