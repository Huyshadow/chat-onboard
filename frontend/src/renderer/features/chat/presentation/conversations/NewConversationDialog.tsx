import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { DirectoryPort, NewConversationRequest, Person } from '@renderer/features/chat/application/directory/directory-port';
import { avatarInitial, hueOf } from '../shared/model';
import { newConversationMessageFor } from '../shared/ui-copy';

export const MIN_QUERY = 2;
/** The wait after the last keystroke before a search goes out. */
export const SEARCH_DELAY_MS = 250;
// The creator plus these picks is at most the server's 50-member cap (chat.MaxGroupMembers).
export const MAX_GROUP_PICKS = 49;
const MAX_TITLE = 64;

/** The name a group gets when none is typed: its people's first names, "Anna, Chloe", with "+N" for those that do not fit
 * in a title. */
export function defaultGroupTitle(people: readonly Person[]): string {
  const names = people.map((p) => p.displayName.trim().split(/\s+/)[0] || p.id);
  for (let shown = names.length; shown > 1; shown--) {
    const rest = names.length - shown;
    const title = names.slice(0, shown).join(', ') + (rest > 0 ? ` +${rest}` : '');
    if (title.length <= MAX_TITLE) return title;
  }
  const rest = names.length - 1;
  return (names[0] ?? '').slice(0, MAX_TITLE - (rest > 0 ? ` +${rest}`.length : 0)) + (rest > 0 ? ` +${rest}` : '');
}

/** "New chat": find a person by name or account, then start a direct chat with one or a group with several.
 * It is search first. There is no list of everyone: a few ranked hits, and how many matched in all. */
export function NewConversationDialog({ directory, directChats, presence, onOpen, onClose }: {
  directory: DirectoryPort;
  /** The direct chats that exist, by the other person's account name. */
  directChats: ReadonlyMap<string, number>;
  /** Who is online, by account name; a result shows a dot once its person has an answer (the account service only answers
   * for people the caller already shares a conversation with). Omitted where a platform has none. */
  presence?: ReadonlyMap<string, boolean>;
  onOpen(convId: number): void;
  onClose(): void;
}) {
  const [mode, setMode] = useState<'direct' | 'group'>('direct');
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ users: Person[]; total: number } | null>(null);
  const [picked, setPicked] = useState<Person[]>([]);
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const titleId = useId();

  useEffect(() => searchRef.current?.focus(), []);

  useEffect(() => {
    const text = query.trim();
    if (text.length < MIN_QUERY) {
      setFound(null);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      void directory.searchUsers({ query: text }).then((res) => {
        if (!alive) return;
        if (res.ok) {
          setFound(res.data);
          setError(null);
        } else {
          setFound(null);
          setError(newConversationMessageFor(res.error.code));
        }
      });
    }, SEARCH_DELAY_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [directory, query]);

  async function create(req: NewConversationRequest) {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await directory.createConversation(req);
    setBusy(false);
    if (res.ok) onOpen(res.data.convId);
    else setError(newConversationMessageFor(res.error.code));
  }

  function choose(person: Person) {
    if (mode === 'direct') {
      void create({ kind: 'direct', members: [person.id] });
      return;
    }
    setPicked((current) => {
      if (current.some((p) => p.id === person.id)) return current.filter((p) => p.id !== person.id);
      return current.length >= MAX_GROUP_PICKS ? current : [...current, person];
    });
  }

  const isPicked = (id: string) => picked.some((p) => p.id === id);
  const unpick = (id: string) => setPicked((current) => current.filter((p) => p.id !== id));

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onClose();
    }
  }

  const fallbackName = defaultGroupTitle(picked);
  const name = title.trim() || fallbackName;
  const canCreate = mode === 'group' && picked.length >= 2 && !busy;

  return (
    <div className="chat-dialog-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="chat-dialog" onKeyDown={onKeyDown}>
        <header className="chat-dialog-head">
          <h2 id={titleId}>New conversation</h2>
          <button type="button" className="btn-ghost chat-hit chat-dialog-close" aria-label="Close" onClick={onClose}>
            <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </header>

        <div role="radiogroup" aria-label="Kind" className="chat-dialog-modes">
          {(['direct', 'group'] as const).map((kind) => (
            <label key={kind} data-checked={mode === kind}>
              <input type="radio" name="kind" value={kind} checked={mode === kind} onChange={() => setMode(kind)} aria-label={kind === 'direct' ? 'Direct' : 'Group'} />
              {kind === 'direct' ? 'Direct' : 'Group'}
            </label>
          ))}
        </div>

        {mode === 'group' && (
          <>
            <label className="chat-dialog-field">
              Group name (optional)
              <input type="text" value={title} maxLength={MAX_TITLE} onChange={(e) => setTitle(e.target.value)} placeholder={fallbackName || 'Weekend hike'} />
            </label>
            {picked.length > 0 && (
              <ul className="chat-chips" aria-label="People in the group">
                {picked.map((p) => (
                  <li key={p.id} data-hue={hueOf(p.id)}>
                    <span className="chat-avatar" aria-hidden="true">{avatarInitial(p.displayName)}</span>
                    {p.displayName}
                    <button type="button" className="chat-hit chat-chip-remove" aria-label={`Remove ${p.displayName}`} onClick={() => unpick(p.id)}>
                      <svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                        <path d="M6 6l12 12M18 6 6 18" />
                      </svg>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        <label className="chat-dialog-field">
          Find people
          <span className="chat-dialog-search">
            <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input ref={searchRef} type="search" role="searchbox" aria-label="Find people" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name or account" autoComplete="off" />
          </span>
        </label>

        <div className="chat-dialog-results" aria-live="polite">
          {found && found.users.length > 0 && (
            <>
              <p className="chat-meta">{found.total > found.users.length ? `Top ${found.users.length} of ${found.total}` : `${found.total} found`}</p>
              <ul>
                {found.users.map((p) => {
                  const chatting = mode === 'direct' && directChats.has(p.id);
                  const person = (
                    <>
                      <span className="chat-person-who">
                        <span className="chat-avatar" aria-hidden="true">{avatarInitial(p.displayName)}</span>
                        {presence?.has(p.id) && <span className="chat-presence-dot" role="img" aria-label={presence.get(p.id) ? 'Online' : 'Offline'} data-online={presence.get(p.id)} />}
                      </span>
                      <span className="chat-result-text">
                        <span>{p.displayName}</span>
                        <span className="chat-meta">{p.id}</span>
                      </span>
                    </>
                  );
                  return (
                    <li key={p.id} data-hue={hueOf(p.id)}>
                      {mode === 'direct' ? (
                        <button type="button" className="chat-person" disabled={busy} onClick={() => choose(p)}>
                          {person}
                          {chatting && <span className="chat-result-tag">Already chatting</span>}
                        </button>
                      ) : (
                        <label className="chat-person">
                          {person}
                          <input type="checkbox" checked={isPicked(p.id)} disabled={busy || (!isPicked(p.id) && picked.length >= MAX_GROUP_PICKS)} onChange={() => choose(p)} />
                        </label>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {found && found.users.length === 0 && <p className="chat-meta">No one found</p>}
          {!found && query.trim().length < MIN_QUERY && <p className="chat-meta">Type at least {MIN_QUERY} letters of a name or account.</p>}
        </div>

        {error && <p role="alert">{error}</p>}

        <footer className="chat-dialog-foot">
          {mode === 'group' && <p className="chat-meta">{picked.length < 2 ? 'Pick at least 2 people.' : `${picked.length} people`}</p>}
          <button type="button" className="chat-dialog-cancel" onClick={onClose}>
            Cancel
          </button>
          {mode === 'group' && (
            <button
              type="button"
              className="btn-primary"
              disabled={!canCreate}
              onClick={() => void create({ kind: 'group', title: name, members: picked.map((p) => p.id) })}
            >
              Create group
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
