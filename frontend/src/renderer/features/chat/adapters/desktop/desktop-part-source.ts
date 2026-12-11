import { reactPartSha } from '@shared/react-part-path';
import type { PageProbe } from '../../ports/page-probe';
import type { DesktopChatPort } from '../../ports/desktop-chat';
import type { ReactPartSource } from '../../ports/react-part-source';
import { createPartSource } from '../part-source';

/** Desktop: a downloaded part is `media://r/<sha256>` (the main process serves it); a clip's JSON is read through the chat IPC. */
export function createDesktopPartSource(chat: Pick<DesktopChatPort, 'reactPartText'>, probe?: PageProbe): ReactPartSource {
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
    ...(probe && { observer: () => probe.observer() }),
  });
}
