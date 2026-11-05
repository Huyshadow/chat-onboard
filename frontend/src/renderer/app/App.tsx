import { useEffect } from 'react';
import { ChatPanel } from '../features/chat/presentation/components/ChatPanel';
import type { DesktopRendererAccess } from '../features/chat/adapters/desktop/desktop-chat-access';
import { readyReporter } from '../lib/perf';

export function App({ access }: { access: DesktopRendererAccess }) {
  useEffect(() => {
    readyReporter.firstRender();
    void readyReporter.interactive().catch(() => undefined);
  }, []);
  return (
    <main className="app-main" style={{display: "inline-block", overflow: "hidden"}}><ChatPanel access={access} /></main>
  );
}
