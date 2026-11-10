/** "● Active now" or "○ Offline" for a person in a direct chat; nothing while there is no answer. The words carry the
 * meaning, so colour is not the only cue. */
export function PresenceLabel({ online }: { online: boolean | undefined }) {
  if (online === undefined) return null;
  return (
    <span className="chat-presence" data-online={online}>
      <span className="chat-presence-mark" aria-hidden="true">{online ? '●' : '○'}</span> {online ? 'Active now' : 'Offline'}
    </span>
  );
}
