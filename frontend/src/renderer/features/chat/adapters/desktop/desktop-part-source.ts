import { reactPartSha } from '@shared/react-part-path';
import type { PageProbe } from '../../ports/page-probe';
import type { DesktopChatPort } from '../../ports/desktop-chat';
import type { ReactPartSource } from '../../ports/react-part-source';
import { createPartSource } from '../part-source';

/** Desktop: a downloaded part is `media://r/<sha256>` (the main process serves it); a clip's JSON is read through the chat IPC. */
export function createDesktopPartSource(chat: Pick<DesktopChatPort, 'reactPartText' | 'wantReactPart' | 'prefetchReactParts'>, probe?: PageProbe): ReactPartSource {
  return createPartSource({
    url: (localPath) => {
      const sha = reactPartSha(localPath);
      return sha === null ? null : `media://r/${sha}`;
    },
    text: async (localPath) => {
      const result = await chat.reactPartText({ localPath });
      if (!result.ok) throw new Error(`react part text: ${result.error.code}`);
      return result.data.text;
    },
    // Fire and forget: the part arrives as a catalogue change; a refused or failed ask is made again on the next miss.
    want: (key, part, missingFile) => { void Promise.resolve(chat.wantReactPart({ key, part, ...(missingFile && { missingFile }) })).catch(() => undefined); },
    prefetch: (keys) => { void Promise.resolve(chat.prefetchReactParts({ keys: [...keys] })).catch(() => undefined); },
    ...(probe && { observer: () => probe.observer() }),
  });
}
