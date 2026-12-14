-- Six more builtin reacts (ids ...0027-0032), after 007's twenty, so the picker's panel fills four rows of eight.
-- Same shape as 007: version 1, svg, a relative static path and a placeholder hash the loader overwrites.
-- ON CONFLICT DO NOTHING: running it again, or on a database where `chat reacts load` already wrote one of
-- these keys, changes nothing.
INSERT INTO reacts (react_id, react_key, asset_version, display_name, renderer, static_path, content_sha256)
SELECT v.id::uuid, v.k, 1, v.name, 'svg', 'reacts/' || v.k || '/1.svg', repeat('0', 64)
FROM (VALUES
    ('00000000-0000-7000-8000-000000000027', 'kiss', 'Kiss'),
    ('00000000-0000-7000-8000-000000000028', 'pill', 'Pill'),
    ('00000000-0000-7000-8000-000000000029', 'seenoevil', 'See no evil'),
    ('00000000-0000-7000-8000-000000000030', 'cool', 'Cool'),
    ('00000000-0000-7000-8000-000000000031', 'alien', 'Alien'),
    ('00000000-0000-7000-8000-000000000032', 'shrug', 'Shrug')
) AS v(id, k, name)
ON CONFLICT DO NOTHING;
