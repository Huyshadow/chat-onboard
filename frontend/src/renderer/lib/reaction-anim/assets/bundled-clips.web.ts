// The bar reacts' press clips, inlined: one chunk that bundled-inline.web.ts loads right after the page's own.
export const clips = import.meta.glob(
  ['../../../assets/reactions/*/center.json', '../../../assets/reactions/*/around.json', '../../../assets/reactions/*/activate.json', '../../../assets/reactions/*/effect.json'],
  { eager: true, query: '?raw', import: 'default' },
);
