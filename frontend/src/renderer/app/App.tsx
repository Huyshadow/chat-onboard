import { useEffect } from 'react';
import { ChatPanel } from '../features/chat/components/ChatPanel';
import { readyReporter } from '../lib/perf';

export function App() {
  useEffect(() => {
    readyReporter.firstRender();
    void readyReporter.interactive().catch(() => undefined);
  }, []);
  return (
    <main className="app-main" style={{display: "inline-block", overflow: "hidden"}}><ChatPanel /></main>
  );
}
