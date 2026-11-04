const COMBINING_MARKS = /\p{M}+/gu;
const FOLDED_ASCII = /^[a-z0-9]+$/;

// NFD splits "ế" into "e" + marks, but "đ" is a distinct letter with no decomposition, so it is mapped by hand.
export function foldTermSlow(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFD')
    .replace(COMBINING_MARKS, '')
    .replace(/đ/g, 'd')
    .normalize('NFC');
}

// Most words in a note are already lower-case ASCII, which every step above leaves untouched.
export function foldTerm(raw: string): string {
  return FOLDED_ASCII.test(raw) ? raw : foldTermSlow(raw);
}
