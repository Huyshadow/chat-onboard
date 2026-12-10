import { useState, type FormEvent } from 'react';
import type { WebAuthApi } from '../features/chat/ports/web-auth';
import type { BrowserChatAccess } from '../features/chat/application/access/chat-access';
import type { BrowserAction } from '../features/chat/application/access/browser-chat';
import type { DirectoryPort } from '../features/chat/application/directory/directory-port';
import { ChatShell } from '../features/chat/presentation/shell/ChatShell';
import { useBrowserChat } from '../features/chat/presentation/shell/state/useBrowserChat';
import { useWebSession } from '../features/chat/presentation/shell/state/useWebSession';
import { statusTone } from '../features/chat/presentation/shared/model';
import { themeStore, type ThemeStore } from './theme/themeStore';
import { ChatLayout } from './ChatLayout';
import { useThemeChoice } from './theme/useThemeChoice';

export interface WebChatProps {
  access: BrowserChatAccess;
  auth: WebAuthApi;
  /** Builds the page's directory. `onSessionEnded` is for the directory to call when the account session is over. */
  createDirectory(onSessionEnded: () => void): DirectoryPort;
  pollMs?: number;
  themes?: ThemeStore;
  /** The blob URL of a custom react still the Worker downloaded (web); null before its bytes arrived. */
  stillUrl?: (mediaId: string) => string | null;
}

export function WebChat({ access, auth, createDirectory, pollMs = 500, themes = themeStore, stillUrl }: WebChatProps) {
  const { theme, changeTheme } = useThemeChoice(themes);
  const chat = useBrowserChat(access, pollMs);
  const [draft, setDraft] = useState('');
  const { snapshot, selected, error, outage, busy } = chat.view;

  async function act(action: BrowserAction): Promise<boolean> {
    const accepted = await chat.act(action);
    if (accepted && (action.type === 'signOut' || action.type === 'configure')) setDraft('');
    return accepted;
  }

  const session = useWebSession({ auth, coordinator: chat.coordinator, act, snapshot });
  // Built once: a new port on every render would reload everything that depends on it.
  const [directory] = useState(() => createDirectory(session.endSession));

  const select = (convId: number | undefined) => {
    chat.select(convId);
    setDraft('');
  };
  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (busy || selected === undefined || !draft.trim()) return;
    // The box empties as the bubble is drawn; a refused send gives the text back unless something new was typed.
    const typed = draft;
    setDraft('');
    if (!(await act({ type: 'send', body: typed.trim() }))) setDraft((current) => (current === '' ? typed : current));
  }
  // The draft rides along as the caption and is cleared only once the Worker has queued the file.
  async function sendFile(file: File) {
    if (busy || selected === undefined) return;
    if (await act({ type: 'sendFile', file, body: draft.trim() })) setDraft('');
  }

  const signedIn = snapshot.user !== null;
  const connection = outage ? 'bridge_unavailable' : snapshot.state;
  const statusText = outage ? 'Bridge unavailable' : snapshot.state === 'off' ? 'Ready to connect' : snapshot.state;
  const tone = outage ? 'bad' : statusTone(snapshot.state);
  return (
    <main className="app-main">
      <ChatShell
        platform="browser"
        alwaysHeader
        statusTestId="web-status"
        device={snapshot.device ?? null}
        user={snapshot.user}
        displayName={session.account?.displayName ?? null}
        signedIn={signedIn}
        loading={session.loading}
        statusState={connection}
        tone={tone}
        statusText={statusText}
        pending={0}
        unread={Object.values(snapshot.unread ?? {}).reduce((sum, n) => sum + n, 0)}
        notice={snapshot.notice ?? session.notice}
        error={error ?? outage ?? session.loginError}
        busy={busy || session.signingIn}
        banner={outage || snapshot.state !== 'online' ? { text: `${statusText}${snapshot.node ? ` · ${snapshot.node}` : ''}`, tone } : null}
        onSignIn={(login, password) => void session.signIn(login, password)}
        onSignOut={() => void session.signOut()}
        theme={theme}
        onThemeChange={changeTheme}
      >
        <ChatLayout user={snapshot.user ?? ''} chat={chat.view} select={select} setDirectoryIds={chat.setDirectoryIds} directory={directory} markRead={access.markRead} front={access.front} reacts={access.reacts} stillUrl={stillUrl}
          loadOlder={chat.coordinator ? (beforeShow) => chat.coordinator!.loadOlder(beforeShow) : undefined}
          controls={{ draft, setDraft, act, send, sendFile, toasts: chat.toasts }} />
      </ChatShell>
    </main>
  );
}
