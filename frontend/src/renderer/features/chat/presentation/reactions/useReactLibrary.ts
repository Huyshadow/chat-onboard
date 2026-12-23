import { useEffect, useState } from 'react';
import type { ChatViewReact, ChatViewReactUpload } from '@shared/domain/chat-view';
import type { DesktopRendererAccess } from '@renderer/features/chat/ports/desktop-access';
import { keepSame } from '../thread/messages/thread-message';

export interface ReactLibrary {
  catalogue: ChatViewReact[];
  uploads: ChatViewReactUpload[];
}

/** The desktop's react catalogue and my uploads, reloaded when the library changes and on coming online. The chat list and the open thread share it. */
export function useReactLibrary(access: DesktopRendererAccess): ReactLibrary | undefined {
  const [reactLibrary, setReactLibrary] = useState<ReactLibrary>();
  useEffect(() => {
    let version = 0;
    const load = () => {
      const requested = ++version;
      void access.chat.reactUploads().then((result) => {
        if (requested === version && result.ok) setReactLibrary((held) => keepSame(held, result.data));
      }, () => undefined);
    };
    const stopLibrary = access.chat.onReactLibraryChanged(load);
    const stopStatus = access.chat.onStatus((status) => {
      if (status.state === 'online') load();
    });
    load();
    return () => { version++; stopLibrary(); stopStatus(); };
  }, [access]);
  return reactLibrary;
}
