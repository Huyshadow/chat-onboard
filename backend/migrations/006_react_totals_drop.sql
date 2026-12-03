-- Reaction-log cutover: react_ops is the durable source; clients fold its rows into counts.
-- Keep every log row and its global id, but remove the old totals and per-message revision.
DROP VIEW IF EXISTS conv_events;
DROP INDEX IF EXISTS react_ops_rev_unique;
ALTER TABLE react_ops DROP COLUMN IF EXISTS rev;
DROP TABLE IF EXISTS message_reactions;
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_reaction_revision_check;
ALTER TABLE messages DROP COLUMN IF EXISTS reaction_revision;

-- The inspection view uses the log sequence as the react event identity. Message and recall rows
-- have no react-log id, so their id remains NULL.
CREATE OR REPLACE VIEW conv_events AS
SELECT m.conv_id, m.created_at AS at,
       CASE WHEN m.kind = 'recall' THEN 'recall' ELSE 'message' END AS kind,
       m.server_id, NULL::bigint AS id, m.sender_user AS actor_user, m.sender_device AS actor_device,
       m.client_msg_id AS client_id, NULL::text AS react_key, NULL::text AS op,
       'ok'::text AS status, NULL::text AS code
  FROM messages m
UNION ALL
SELECT r.conv_id, r.created_at, 'react', r.server_id, r.id, r.user_id, r.device_id,
       r.client_react_id, r.react_key, r.op, r.status, r.code
  FROM react_ops r
 ORDER BY 1, 2;
