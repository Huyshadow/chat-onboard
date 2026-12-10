-- Twenty more builtin reacts (ids ...0007-0026), after the six of 001, so the picker's panel lists the
-- whole bundled set. Same shape as 001's seed: version 1, svg, a relative static path and a placeholder
-- hash the loader overwrites. ON CONFLICT DO NOTHING: running it again, or on a database where
-- `chat reacts load` already wrote one of these keys, changes nothing.
INSERT INTO reacts (react_id, react_key, asset_version, display_name, renderer, static_path, content_sha256)
SELECT v.id::uuid, v.k, 1, v.name, 'svg', 'reacts/' || v.k || '/1.svg', repeat('0', 64)
FROM (VALUES
    ('00000000-0000-7000-8000-000000000007', 'dislike', 'Dislike'),
    ('00000000-0000-7000-8000-000000000008', 'fire', 'Fire'),
    ('00000000-0000-7000-8000-000000000009', 'adore', 'Adore'),
    ('00000000-0000-7000-8000-000000000010', 'clap', 'Clap'),
    ('00000000-0000-7000-8000-000000000011', 'thinking', 'Thinking'),
    ('00000000-0000-7000-8000-000000000012', 'mindblown', 'Mind blown'),
    ('00000000-0000-7000-8000-000000000013', 'scream', 'Scream'),
    ('00000000-0000-7000-8000-000000000014', 'party', 'Party'),
    ('00000000-0000-7000-8000-000000000015', 'vomit', 'Vomit'),
    ('00000000-0000-7000-8000-000000000016', 'poo', 'Poo'),
    ('00000000-0000-7000-8000-000000000017', 'pray', 'Pray'),
    ('00000000-0000-7000-8000-000000000018', 'ok', 'OK'),
    ('00000000-0000-7000-8000-000000000019', 'peace', 'Peace'),
    ('00000000-0000-7000-8000-000000000020', 'clown', 'Clown'),
    ('00000000-0000-7000-8000-000000000021', 'yawn', 'Yawn'),
    ('00000000-0000-7000-8000-000000000022', 'woozy', 'Woozy'),
    ('00000000-0000-7000-8000-000000000023', 'loveeyes', 'Love eyes'),
    ('00000000-0000-7000-8000-000000000024', 'whale', 'Whale'),
    ('00000000-0000-7000-8000-000000000025', 'heartfire', 'Heart on fire'),
    ('00000000-0000-7000-8000-000000000026', 'moon', 'Moon')
) AS v(id, k, name)
ON CONFLICT DO NOTHING;
