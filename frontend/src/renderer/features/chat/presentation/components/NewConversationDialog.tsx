import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { DirectoryPort, NewConversationRequest, Person } from '@renderer/features/chat/application/directory-port';
import { avatarInitial, hueOf } from '../utils/model';
import { newConversationMessageFor } from '../utils/ui-copy';

export const MIN_QUERY = 2;
/** The wait after the last keystroke before a search goes out. */
export const SEARCH_DELAY_MS = 250;
export const MAX_GROUP_PICKS = 100;
const MAX_TITLE = 64;

/** The name a group gets when none is typed: the people's names, as many as fit, then "+N" for the rest. */
export function defaultGroupName(people: readonly Person[]): string {
  const names = people.map((p) => p.displayName);
  for (let shown = names.length; shown > 0; shown--) {
    const rest = names.length - shown;
    const text = names.slice(0, shown).join(', ') + (rest > 0 ? ` +${rest}` : '');
    if (text.length <= MAX_TITLE) return text;
  }
  return names[0]?.slice(0, MAX_TITLE) ?? '';
}

/** "New chat": find a person by name or account, then start a direct chat with one or a group with several.
 * It is search first. There is no list of everyone: a few ranked hits, and how many matched in all. */
export function NewConversationDialog({ directory, directChats, onOpen, onClose }: {
  directory: DirectoryPort;
  /** The direct chats that exist, by the other person's account name. */
  directChats: ReadonlyMap<string, number>;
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

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onClose();
    }
  }

  const fallbackName = defaultGroupName(picked);
  const name = title.trim() || fallbackName;
  const canCreate = mode === 'group' && picked.length >= 2 && !busy;

  return (
    <div className="chat-dialog-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="chat-dialog" onKeyDown={onKeyDown}>
        <header className="chat-dialog-head">
          <h2 id={titleId}>New conversation</h2>
          <button type="button" className="btn-ghost chat-dialog-close" aria-label="Close" onClick={onClose}>
            <svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="M5 5l10 10M15 5 5 15" />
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
              <input type="text" value={title} maxLength={MAX_TITLE} onChange={(e) => setTitle(e.target.value)} placeholder={fallbackName || 'The people you add'} />
            </label>
            {picked.length > 0 && (
              <ul className="chat-chips" aria-label="People in the group">
                {picked.map((p) => (
                  <li key={p.id} data-hue={hueOf(p.id)}>
                    {p.displayName}
                    <button type="button" className="chat-chip-remove" aria-label={`Remove ${p.displayName}`} onClick={() => setPicked((c) => c.filter((x) => x.id !== p.id))}>
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        <label className="chat-dialog-field">
          Find people
          <input ref={searchRef} type="search" role="searchbox" aria-label="Find people" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name or account" autoComplete="off" />
        </label>

        <div className="chat-dialog-results" aria-live="polite">
          {found && found.users.length > 0 && (
            <>
              <p className="chat-meta">{found.total > found.users.length ? `Top ${found.users.length} of ${found.total}` : `${found.total} found`}</p>
              <ul>
                {found.users.map((p) => {
                  const chatting = mode === 'direct' && directChats.has(p.id);
                  const added = picked.some((x) => x.id === p.id);
                  return (
                    <li key={p.id} data-hue={hueOf(p.id)}>
                      <button type="button" disabled={busy} onClick={() => choose(p)}>
                        <span className="chat-avatar" aria-hidden="true">{avatarInitial(p.displayName)}</span>
                        <span className="chat-result-text">
                          <span>{p.displayName}</span>
                          <span className="chat-meta">{p.id}</span>
                        </span>
                        {chatting && <span className="chat-result-tag">Already chatting</span>}
                        {mode === 'group' && added && <span className="chat-result-tag">Added</span>}
                      </button>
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

        {mode === 'group' && (
          <footer className="chat-dialog-foot">
            <p className="chat-meta">{picked.length < 2 ? 'Pick at least 2 people.' : `${picked.length} people`}</p>
            <button
              type="button"
              className="btn-primary"
              disabled={!canCreate}
              onClick={() => void create({ kind: 'group', title: name, members: picked.map((p) => p.id) })}
            >
              Create group
            </button>
          </footer>
        )}
      </div>
    </div>
  );
}
