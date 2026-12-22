// The 38 seeded reacts, shared by the import script and its test. Order = seed order: the react_id of the n-th key is
// 00000000-0000-7000-8000-<n, 12 digits> (migrations 001, 007 and 009; lol and the five faces have no migration, `chat reacts load` adds their rows), and the manifest keeps those ids.

/** Seeded react key → Telegram reaction folder (Telegram has no 😆 or 😮; these are the closest). */
export const MAPPING = {
  like: '02_Thumbs_Up',
  heart: '01_Red_Heart',
  haha: '07_Beaming_Face',
  wow: '14_Star_Struck',
  sad: '12_Crying_Face',
  angry: '11_Face_with_Symbols_on_Mouth',
  dislike: '03_Thumbs_Down',
  fire: '04_Fire',
  adore: '05_Smiling_Face_with_Hearts',
  clap: '06_Clapping_Hands',
  thinking: '08_Thinking_Face',
  mindblown: '09_Exploding_Head',
  scream: '10_Screaming_Face',
  party: '13_Party_Popper',
  vomit: '15_Face_Vomiting',
  poo: '16_Pile_of_Poo',
  pray: '17_Folded_Hands',
  ok: '18_Okay',
  peace: '19_Dove_of_Peace',
  clown: '20_Clown_Face',
  yawn: '21_Yawning_Face',
  woozy: '22_Woozy_Face',
  loveeyes: '23_Smiling_Face_with_Heart_Eyes',
  whale: '24_Whale',
  heartfire: '25_Heart_on_Fire',
  moon: '26_New_Moon_Face',
  kiss: '65_Face_Blowing_a_Kiss',
  pill: '66_Pill',
  seenoevil: '48_See_No_Evil_Monkey',
  cool: '68_Smiling_Face_with_Sunglasses',
  alien: '69_Alien_Monster',
  shrug: '70_Shrugging_Man',
  lol: '90_LOL',
  chill: '91_Chill',
  serious: '92_Serious',
  bigsmile: '93_Big_Smile',
  sideeye: '94_Side_Eye',
  proud: '95_Proud',
};
export const JSONS = ['hover.json', 'center.json', 'around.json', 'effect.json', 'activate.json'];


/** The six reacts the app bundles and the bar shows first; every other key comes from the server. */
export const BAR_KEYS = ['like', 'heart', 'haha', 'wow', 'sad', 'angry'];

/** display_name of each seeded row (001 = initcap of the key, 007 = these). */
export const DISPLAY_NAMES = {
  like: 'Like', heart: 'Heart', haha: 'Haha', wow: 'Wow', sad: 'Sad', angry: 'Angry',
  dislike: 'Dislike', fire: 'Fire', adore: 'Adore', clap: 'Clap', thinking: 'Thinking', mindblown: 'Mind blown',
  scream: 'Scream', party: 'Party', vomit: 'Vomit', poo: 'Poo', pray: 'Pray', ok: 'OK', peace: 'Peace', clown: 'Clown',
  yawn: 'Yawn', woozy: 'Woozy', loveeyes: 'Love eyes', whale: 'Whale', heartfire: 'Heart on fire', moon: 'Moon',
  kiss: 'Kiss', pill: 'Pill', seenoevil: 'See no evil', cool: 'Cool', alien: 'Alien', shrug: 'Shrug',
  lol: 'LOL', chill: 'Chill', serious: 'Serious', bigsmile: 'Big smile', sideeye: 'Side eye', proud: 'Proud',
};

/** The seeded react_id of a key (its 1-based place in MAPPING). */
export function seedId(key) {
  const n = Object.keys(MAPPING).indexOf(key) + 1;
  if (n < 1) throw new Error(`unknown react key ${key}`);
  return `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}
