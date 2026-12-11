import { readReactPart } from '@chat/adapters/media/desktop-react-parts';
import type { chatReactPartText } from '@shared/ipc/channels/chat';
import { IpcError } from '@shared/ipc/errors';
import type { Handler } from '@platform/router';

/** chat:reactPartText: the Lottie JSON of one saved part. Only a validated `r/<sha256>` is read, and only from `dir` (userData/reacts). */
export function makeReactPartTextHandler(dir: string): Handler<typeof chatReactPartText> {
  return async (req) => {
    const bytes = await readReactPart(dir, req.localPath);
    if (bytes === null) throw new IpcError('E_NOT_FOUND', 'That react part is not saved on this device');
    return { text: new TextDecoder().decode(bytes) };
  };
}
