import { BANNER_COPY, type ChatBanner } from '../utils/send-status';

/**
 * What the send path says about a chat, above its composer: Waiting for network, Storage full or a sync that failed.
 * One component for the desktop and the web, so both read the same words.
 */
export function NetworkBanner({ banner }: { banner: ChatBanner }) {
  if (banner === null) return null;
  return (
    <p className="chat-netbanner" role="status" data-testid="network-banner" data-banner={banner}>
      {BANNER_COPY[banner]}
    </p>
  );
}
