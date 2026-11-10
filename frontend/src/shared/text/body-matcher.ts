import { foldTerm } from './fold';

/** Every folded query word must appear in the folded body: "tieng viet" finds "tiếng Việt". A blank query matches nothing. */
export function bodyMatcher(query: string): ((folded: string) => boolean) | null {
  const words = foldTerm(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  return (folded) => words.every((w) => folded.includes(w));
}
