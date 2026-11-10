import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type MutableRefObject } from 'react';
import { MAX_CHAT_BODY } from '@shared/limits';
import { SESSION_ENDED } from '@shared/domain/auth-copy';
import { SIGNED_OUT } from '@shared/web-chat';
import type { WebAccount, WebAuthApi } from '../features/chat/adapters/web/auth-api';
import type { BrowserChatAccess } from '../features/chat/application/chat-access';
import { createBrowserChatCoordinator, type BrowserAction, type BrowserChatCoordinator, type BrowserChatView } from '../features/chat/application/browser-chat';
import type { DirectoryPort } from '../features/chat/application/directory-port';
import { ChatShell } from '../features/chat/presentation/components/ChatShell';
import { ConversationRail } from '../features/chat/presentation/components/ConversationRail';
import { NewConversationDialog } from '../features/chat/presentation/components/NewConversationDialog';
import { useConversationTitles } from '../features/chat/presentation/hooks/useConversationTitles';
import { usePresence } from '../features/chat/presentation/hooks/usePresence';
import { PresenceLabel } from '../features/chat/presentation/components/PresenceLabel';
import { avatarInitial, hueOf, statusTone } from '../features/chat/presentation/utils/model';
import { searchLoaded } from '../features/chat/presentation/utils/loaded-search';
import { knownFromLoaded, mergeRows } from '../features/chat/presentation/utils/rail-rows';
import type { ThemeChoice } from '../features/chat/presentation/components/ThemeMenu';
import { applyTheme, themeStore, type ThemeStore } from './themeStore';

const INITIAL_VIEW: BrowserChatView = { snapshot: SIGNED_OUT, loaded: [], selected: undefined, error: null, outage: null, busy: false };

export interface WebChatProps {
  access: BrowserChatAccess;
  auth: WebAuthApi;
  /** Builds the page's directory. `onSessionEnded` is for the directory to call when the account session is over. */
  createDirectory(onSessionEnded: () => void): DirectoryPort;
  pollMs?: number;
  themes?: ThemeStore;
}

export function WebChat({ access, auth, createDirectory, pollMs = 500, themes = themeStore }: WebChatProps) {
  const [theme, setTheme] = useState<ThemeChoice>(() => themes.read());
  function changeTheme(next: ThemeChoice) {
    themes.write(next);
    applyTheme(next);
    setTheme(next);
  }
  const [view, setView] = useState<BrowserChatView>(INITIAL_VIEW);
  const [coordinator, setCoordinator] = useState<BrowserChatCoordinator | null>(null);
  const [draft, setDraft] = useState('');
  const [account, setAccount] = useState<WebAccount | null>(null);
  // True until the bridge has said who this browser is (the refresh cookie survives a reload).
  const [restoring, setRestoring] = useState(true);
  const [restoreNote, setRestoreNote] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const { snapshot, loaded, selected, error, outage, busy } = view;
  // The conversations the account directory lists, kept by the body; the coordinator keeps a selection while one knows it.
  const directoryIds = useRef<ReadonlySet<number>>(new Set());
  const live = useRef<BrowserChatCoordinator | null>(null);
  const ending = useRef(false);

  useEffect(() => {
    const next = createBrowserChatCoordinator({ access, signedOut: SIGNED_OUT, publish: setView, newRequestKey: () => crypto.randomUUID(), directoryIds: () => directoryIds.current });
    live.current = next;
    setCoordinator(next);
    return () => {
      next.dispose();
      live.current = null;
      setCoordinator(null);
    };
  }, [access]);

  // The account service ended the session while a directory call was in flight: stop the Worker, drop the cookie, say why.
  // The same ending as a session the Worker reports revoked (the effect below), reached from the directory instead.
  const endSession = useCallback(() => {
    if (ending.current) return;
    ending.current = true;
    void (async () => {
      // An action in flight refuses a second one, so the sign-out waits its turn.
      for (let attempt = 0; attempt < 5; attempt++) {
        if (await live.current?.act({ type: 'signOut' })) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      setAccount(null);
      setNotice(SESSION_ENDED);
      void auth.logout();
      ending.current = false;
    })();
  }, [auth]);
  // Built once: a new port on every render would reload everything that depends on it.
  const [directory] = useState(() => createDirectory(endSession));

  // A reload keeps the HttpOnly cookie: ask the bridge who we are and, if signed in, start the Worker for that account.
  // The bridge or account service being down is retried, never treated as signed out.
  useEffect(() => {
    if (!coordinator) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function restore() {
      try {
        const result = await auth.session();
        if (!alive) return;
        if (result.user) {
          setAccount(result.user);
          await coordinator!.act({ type: 'configure', user: result.user.id });
        } else setNotice(result.notice);
        if (alive) { setRestoring(false); setRestoreNote(null); }
      } catch {
        if (!alive) return;
        setRestoreNote('Reconnecting…');
        timer = setTimeout(() => { void restore(); }, 2000);
      }
    }
    void restore();
    return () => { alive = false; clearTimeout(timer); };
  }, [coordinator, auth]);

  // The account service ended the session while the page was open (revoked, disabled, expired): drop the cookie too.
  useEffect(() => {
    if (snapshot.user === null && snapshot.notice === SESSION_ENDED) {
      setAccount(null);
      void auth.logout();
    }
  }, [snapshot.user, snapshot.notice, auth]);

  // The loop restarts when the selection changes, so a newly picked conversation is fetched at once.
  useEffect(() => {
    if (!coordinator) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await coordinator!.poll();
      if (alive) timer = setTimeout(() => { void poll(); }, pollMs);
    }
    void poll();
    return () => { alive = false; clearTimeout(timer); };
  }, [coordinator, selected, pollMs]);

  async function act(action: BrowserAction): Promise<boolean> {
    if (!coordinator) return false;
    const accepted = await coordinator.act(action);
    if (accepted && (action.type === 'signOut' || action.type === 'configure')) setDraft('');
    return accepted;
  }

  async function signIn(login: string, password: string) {
    setLoginError(null);
    setNotice(null);
    setSigningIn(true);
    try {
      const who = await auth.login(login, password);
      setAccount(who);
      if (!(await act({ type: 'configure', user: who.id }))) setAccount(null);
    } catch (err) {
      setAccount(null);
      setLoginError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setSigningIn(false);
    }
  }
  async function signOut() {
    if (!(await act({ type: 'signOut' }))) return;
    setAccount(null);
    setNotice((await auth.logout()).notice);
  }
  async function send(event?: FormEvent) {
    event?.preventDefault();
    if (busy || selected === undefined || !draft.trim()) return;
    if (await act({ type: 'send', body: draft.trim() })) setDraft('');
  }

  const signedIn = snapshot.user !== null;
  const connection = outage ? 'bridge_unavailable' : snapshot.state;
  const statusText = outage ? 'Bridge unavailable' : snapshot.state === 'off' ? 'Ready to connect' : snapshot.state;
  const tone = outage ? 'bad' : statusTone(snapshot.state);
  // Signed in as `account` but the Worker has not posted its first snapshot yet: keep the loading state,
  // never flash the login form at someone who is already signed in.
  const loading = !signedIn && (restoring || account) ? (account ? 'Opening chat…' : restoreNote ?? 'Restoring your session…') : null;
  return (
    <main className="app-main">
      <ChatShell
        platform="browser"
        alwaysHeader
        statusTestId="web-status"
        device={snapshot.device ?? null}
        user={snapshot.user}
        displayName={account?.displayName ?? null}
        signedIn={signedIn}
        loading={loading}
        statusState={connection}
        tone={tone}
        statusText={statusText}
        pending={0}
        notice={snapshot.notice ?? notice}
        error={error ?? outage ?? loginError}
        busy={busy || signingIn}
        banner={outage || snapshot.state !== 'online' ? { text: `${statusText}${snapshot.node ? ` · ${snapshot.node}` : ''}`, tone } : null}
        onSignIn={(login, password) => void signIn(login, password)}
        onSignOut={() => void signOut()}
        theme={theme}
        onThemeChange={changeTheme}
      >
        <WebBody user={snapshot.user ?? ''} snapshot={snapshot} loaded={loaded} selected={selected} busy={busy} draft={draft} setDraft={setDraft}
          coordinator={coordinator} act={act} send={send} directory={directory} directoryIds={directoryIds} />
      </ChatShell>
    </main>
  );
}

interface WebBodyProps {
  user: string;
  snapshot: BrowserChatView['snapshot'];
  loaded: BrowserChatView['loaded'];
  selected: number | undefined;
  busy: boolean;
  draft: string;
  setDraft(draft: string): void;
  coordinator: BrowserChatCoordinator | null;
  act(action: BrowserAction): Promise<boolean>;
  send(event?: FormEvent): Promise<void>;
  directory: DirectoryPort;
  directoryIds: MutableRefObject<ReadonlySet<number>>;
}

function WebBody({ user, snapshot, loaded, selected, busy, draft, setDraft, coordinator, act, send, directory, directoryIds }: WebBodyProps) {
  const online = snapshot.state === 'online';
  const [titles, reloadTitles] = useConversationTitles(directory, user, online);
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState('');
  // A chat made here is real before the directory's list says so; it is trusted until a list loaded after it settles the matter.
  const created = useRef(new Set<number>());
  const awaitingList = useRef(false);

  useEffect(() => {
    if (awaitingList.current) {
      awaitingList.current = false;
      created.current.clear();
    }
    directoryIds.current = new Set([...titles.map((t) => t.convId), ...created.current]);
  }, [titles, directoryIds]);
  useEffect(() => () => { directoryIds.current = new Set(); }, [directoryIds]);

  const known = useMemo(
    () => (snapshot.state === 'online' || snapshot.conversations.length > 0 ? knownFromLoaded(snapshot.conversations, loaded) : null),
    [snapshot.state, snapshot.conversations, loaded],
  );
  const rows = useMemo(() => mergeRows(known, titles), [known, titles]);
  // The search covers the messages this page holds, not all history, and says so when nothing matches.
  const hits = useMemo(() => (query.trim() === '' ? null : searchLoaded(loaded, query)), [loaded, query]);
  const directChats = useMemo(() => new Map(titles.flatMap((t) => (t.kind === 'direct' && t.peer ? [[t.peer, t.convId] as const] : []))), [titles]);
  const open = selected === undefined ? undefined : titles.find((t) => t.convId === selected);
  // One poll for the list and the open thread: the people of the direct chats.
  const peers = useMemo(() => [...new Set(directChats.keys())], [directChats]);
  const presence = usePresence(directory, user, peers, online);
  const title = open?.title ?? null;
  const select = (convId: number | undefined) => {
    coordinator?.selectConversation(convId);
    setDraft('');
  };

  return (
    <div className="chat-layout" data-pane={selected === undefined ? 'list' : 'thread'}>
      <ConversationRail
        rows={rows}
        selected={selected ?? null}
        onSelect={select}
        onNew={() => setCreating(true)}
        creating={creating}
        presence={presence}
        search={{ query, onQuery: setQuery, hits, emptyText: 'No loaded message matches.' }}
        footer={(
          <details className="chat-session-note">
            <summary>About browser sessions</summary>
            <p>Browser sessions are temporary. Unsent messages are lost on sign-out, 30 minutes of inactivity, or bridge shutdown.</p>
          </details>
        )}
      />
      {selected === undefined ? (
        <div className="chat-pick">
          <div className="empty">
            <span className="chat-pick-mark" aria-hidden="true">
              <svg viewBox="0 0 20 20" width="32" height="32" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
                <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h7A2.5 2.5 0 0 1 16 5.5v5a2.5 2.5 0 0 1-2.5 2.5H9l-3.5 3v-3A2.5 2.5 0 0 1 4 10.5z" />
              </svg>
            </span>
            <h2>Start a conversation</h2>
            <p>Pick a conversation to start.</p>
          </div>
        </div>
      ) : (
        <Thread snapshot={snapshot} selected={selected} title={title} kind={open?.kind ?? null} memberCount={open?.memberCount ?? null}
          presence={open?.peer ? presence.get(open.peer) : undefined}
          busy={busy} draft={draft} setDraft={setDraft} act={act} send={send} onBack={() => select(undefined)} />
      )}
      {creating && (
        <NewConversationDialog
          directory={directory}
          directChats={directChats}
          onClose={() => setCreating(false)}
          onOpen={(convId) => {
            created.current.add(convId);
            awaitingList.current = true;
            directoryIds.current = new Set([...directoryIds.current, convId]);
            reloadTitles();
            setCreating(false);
            select(convId);
          }}
        />
      )}
    </div>
  );
}

interface ThreadProps {
  snapshot: BrowserChatView['snapshot'];
  selected: number;
  title: string | null;
  kind: 'direct' | 'group' | null;
  memberCount: number | null;
  presence: boolean | undefined;
  busy: boolean;
  draft: string;
  setDraft(draft: string): void;
  act(action: BrowserAction): Promise<boolean>;
  send(event?: FormEvent): Promise<void>;
  onBack(): void;
}

function Thread({ snapshot, selected, title, kind, memberCount, presence, busy, draft, setDraft, act, send, onBack }: ThreadProps) {
  const messages = snapshot.messages.filter((m) => m.convId === selected);
  return (
    <section className="chat-conv" aria-label="Conversation">
      <header className="chat-thread-header" data-hue={hueOf(selected)} data-kind={kind ?? 'group'}>
        <button type="button" className="chat-back" aria-label="Back to conversations" onClick={onBack}>
          <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 4.5 6.5 10l5.5 5.5" />
          </svg>
        </button>
        <span className="chat-avatar" aria-hidden="true">{title ? avatarInitial(title) : selected}</span>
        <div>
          <h3>{title ?? `Conversation ${selected}`}</h3>
          <p className="chat-meta">
            {kind === 'direct' ? 'Direct message' : memberCount ? `${memberCount} members` : 'Group conversation'}
            {kind === 'direct' && <PresenceLabel online={presence} />}
          </p>
        </div>
      </header>
      <ol className="chat-messages" role="log" aria-label="Messages" aria-live="polite">
        {messages.map((m) => (
          <li key={m.key} className="chat-message" data-testid="web-message" data-state={m.state} data-mine={m.sender === snapshot.user}>
            {m.sender !== snapshot.user && <span className="chat-avatar" aria-hidden="true">{avatarInitial(m.sender)}</span>}
            <div className="chat-bubble">
              <span className={m.sender === snapshot.user && m.state === 'sent' ? 'chat-meta sr-only' : 'chat-meta'}>
                {m.sender === snapshot.user ? 'You' : m.sender}
                {m.state === 'pending' && ' · sending…'}
                {m.state === 'failed' && <span className="chat-failed"> · not sent</span>}
              </span>
              <span className="chat-body">{m.body}</span>
              <time className="chat-time" dateTime={new Date(m.ts).toISOString()}>{new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
              {m.attachment && <small className="chat-meta">Attachment: {m.attachment} (open in desktop)</small>}
              {m.state === 'failed' && (
                <button className="chat-link" type="button" disabled={busy} onClick={() => void act({ type: 'retry', clientMsgId: m.key })}>Retry</button>
              )}
            </div>
          </li>
        ))}
        {messages.length === 0 && <li className="chat-pick"><p className="empty">No messages yet. Say hello!</p></li>}
      </ol>
      <div className="chat-dock">
        <form className="chat-composer" onSubmit={(event) => void send(event)}>
          <textarea aria-label="Message" aria-describedby="chat-composer-hint" value={draft} maxLength={MAX_CHAT_BODY} rows={1}
            disabled={busy} placeholder="Write a message…"
            onChange={(e) => setDraft(e.target.value)} onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }} />
          <div className="chat-composer-bar">
            <button type="submit" className="btn-primary chat-send" aria-label="Send" disabled={busy || !draft.trim()}>
              <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
              </svg>
            </button>
          </div>
        </form>
        <p id="chat-composer-hint" className="chat-meta chat-hint">Enter to send · Shift+Enter for a new line</p>
      </div>
    </section>
  );
}
