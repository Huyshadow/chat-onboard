import { useEffect } from 'react';
import { ChatPanel } from '../features/chat/presentation/shell/ChatPanel';
import type { DesktopRendererAccess } from '../features/chat/ports/desktop-access';
import type { ReadyReporter } from '../lib/ready-reporter';

export function App({ access, readyReporter }: { access: DesktopRendererAccess; readyReporter: ReadyReporter }) {
  useEffect(() => {
    readyReporter.firstRender();
    void readyReporter.interactive().catch(() => undefined);
  }, [readyReporter]);
  return (
    <main className="app-main"><ChatPanel access={access} /></main>
  );
}
