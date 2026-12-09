import type { ChatAccess } from '@renderer/features/chat/application/access/chat-access';

export type Platform = ChatAccess['kind'];

const LABEL: Record<Platform, string> = { desktop: 'Desktop', browser: 'Browser' };

/** A small bubble saying which kind of client this chat is on. The device id, when known, is the hover title. */
export function PlatformTag({ platform, device }: { platform: Platform; device?: string | null }) {
  return (
    <span className="platform-tag" data-platform={platform} title={device || undefined}>
      <svg
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {platform === 'desktop' ? (
          <>
            <rect x="1.75" y="2.5" width="12.5" height="8.5" rx="1.25" />
            <path d="M5.5 14h5M8 11v3" />
          </>
        ) : (
          <>
            <circle cx="8" cy="8" r="6.25" />
            <path d="M1.75 8h12.5M8 1.75c1.8 1.7 2.7 3.8 2.7 6.25S9.8 12.55 8 14.25C6.2 12.55 5.3 10.45 5.3 8S6.2 3.45 8 1.75z" />
          </>
        )}
      </svg>
      {LABEL[platform]}
    </span>
  );
}
