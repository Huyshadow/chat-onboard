import { createContext, useContext, useEffect, useReducer } from 'react';
import type { ReactPartName } from '@shared/domain/chat-domain';
import type { ChatViewReact } from '@shared/domain/chat-view';
import { reactPartSha } from '@shared/react-part-path';
import { partUrl } from '@renderer/lib/reaction-anim/assets/part-url';
import type { ReactPartSource } from '../../ports/react-part-source';

/** Desktop: the `media://r/<sha256>` protocol serves the saved parts. */
export const desktopPartUrl = (localPath: string): string | null => {
  const sha = reactPartSha(localPath);
  return sha === null ? null : `media://r/${sha}`;
};

/** A source with no way to read a clip's text and no reporting (tests, a page entry that gave none): bundled parts and `media://r` images still draw. */
export const createIdlePartSource = (): ReactPartSource => ({
  url: desktopPartUrl,
  text: () => Promise.reject(new Error('no react part source')),
  missing: () => undefined,
});

export const ReactPartSourceContext = createContext<ReactPartSource>(createIdlePartSource());

/**
 * The URL react `key` draws its `part` from (`partUrl`'s rules), or null. A downloaded part the web page cannot name yet re-renders
 * the caller once it can. Reports `react.part_missing` when there is nothing to draw (after paint, never during render).
 * `catalogue`: the stored catalogue as the page has it. A saved file that could not be read (evicted) is read again on each update of
 * it: the chat side saves the same file again under the same path, so the row alone may never change.
 */
export function usePartUrl(key: string, row: ChatViewReact | undefined, part: ReactPartName, catalogue?: unknown): string | null {
  const source = useContext(ReactPartSourceContext);
  const [, ready] = useReducer((n: number) => n + 1, 0);
  const url = partUrl(key, row, part, source.url);
  const localPath = row?.parts?.[part];
  const waiting = url === null && localPath !== undefined && !localPath.startsWith('bundled:');
  // A saved file the page cannot read (web: evicted from Cache Storage) is reported, and the chat side downloads it again.
  useEffect(() => (waiting ? source.whenUrlReady?.(localPath, ready, () => source.missing(key, part, { missingFile: true })) : undefined), [waiting, source, localPath, key, part, catalogue]);
  const none = url === null && !waiting;
  useEffect(() => { if (none) source.missing(key, part); }, [none, source, key, part]);
  return url;
}

export type { ReactPartSource };
