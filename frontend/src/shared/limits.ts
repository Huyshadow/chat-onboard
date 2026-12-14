// Plain values, no zod: the renderer imports these too, and its bundle carries only zod/mini.

/** The server's cap on a message body (backend router.MaxBody). */
export const MAX_CHAT_BODY = 4_000;
export const CHAT_PAGE = 200;
/** Most messages one browser snapshot carries; the bridge and the page's local view both cut to it. */
export const MAX_SNAPSHOT_MESSAGES = 300;
export const MAX_QUERY_CHARS = 200;
export const MAX_CHAT_SEARCH_HITS = 50;
/** How long a call to the account service's directory (titles, people, new chat) may take, from the app or the bridge. */
export const DIRECTORY_TIMEOUT_MS = 10_000;
export const CHAT_SEARCH_PAGE = 200;
export const MAX_CLIENT_MSG_ID = 64;
// A retried send can arrive after the ACK took its entry out of the outbox; the key to id mapping has to outlive it.
export const RECENT_REQUESTS = 64;
export const PREVIEW_CHARS = 80;
export const MAX_UNSENT_LISTED = 100;
/** READ goes out this long after the first markRead of a chat (later ones only raise the owed id). */
export const READ_DEBOUNCE_MS = 300;
/** DELIVERED goes out batched, like Zalo PC's receipt queue (`queue_delay`, 150 ms): a burst of commits sends one frame. */
export const DELIVERED_BATCH_MS = 150;
/** Chats in one DELIVERED frame (Zalo `MAX_CHUNK_WS`); more go in the next frame. */
export const DELIVERED_MAX_CHATS = 50;
export const MAX_DAL_CONVS = 10_000;
export const MAX_DAL_UNSENT = 10_000;
export const MAX_DAL_REACTS = 1_000;
export const MAX_DAL_MEMBERS = 10_000;
/** Members one chat list row names, those who left included (groups hold at most 50 at a time). */
export const MAX_TITLE_MEMBERS = 1_000;
/** conv_receipts rows one load returns (groups hold at most 50 members). */
export const MAX_DAL_RECEIPTS = 100_000;
/** Reaction rows on one message (members × reacts) that one read or history set may carry. */
export const MAX_REACT_ROWS = 5_000;

export const CHAT_NAME_PATTERN = /^[a-z0-9._-]{1,64}$/;
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Collect message writes for one durable transaction. */
export const DAL_WRITE_MAX_ITEMS = 50;
export const DAL_WRITE_MAX_DELAY_MS = 5;

/** SEND_BATCH limits and online retry policy. */
export const BATCH_MAX = 12;
export const BATCH_BYTES = 65_536;
export const ACK_TIMEOUT_MS = 10_000;
export const RESEND_LADDER = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
export const MAX_FAILS = 5;

/** Reactions (protocol v11): a chat's pending ops go out in one REACT batch on this step; there is no item cap (the 1 MiB frame is the bound). */
export const REACT_FLUSH_MS = 500;
/** No REACT_ACK_BATCH in this long: the same batch goes out again after the backoff. */
export const REACT_ACK_TIMEOUT_MS = 5_000;
/** The backoff 1, 2, 4 ... s never waits longer than this (before ±20 % jitter). */
export const REACT_BACKOFF_MAX_MS = 30_000;
/** Rows one `GET /reacts/log` page asks for (the server caps it at 500 too); a crowd on one message is many pages of this size. */
export const REACT_LOG_PAGE = 500;
/** Most rows one log page may carry before this client refuses it (the page asked for REACT_LOG_PAGE; the server adds one to know `more`). */
export const MAX_LOG_ROWS = 501;
/**
 * Received reacts (another member's tap on my message) the page plays at once, out of the renderer's 40 small plays and one big
 * group: the other 8 small stay for the picker's hover loops and my own taps. Big stays 1: the renderer plays one big group at a
 * time and a new one stops it. A received tap over this is dropped, not queued (lib/reaction-anim/core/receive-budget.ts).
 */
export const RECEIVE_PLAYS_SMALL = 32;
export const RECEIVE_PLAYS_BIG = 1;
/** A received tap not played within this long of arriving never plays: scrolling back to it later shows only its count. */
export const RECEIVE_PLAY_TTL_MS = 10_000;
/**
 * A received long press waits this long for the one big slot, then plays as a tap (the small share): a burst of long presses never
 * turns into a queue of big plays running one after another long after the taps.
 */
export const RECEIVE_BIG_WAIT_MS = 2_000;
/**
 * A received play still running this long is stopped and its slot freed: its renderer never answered (a worker that hangs without an
 * error). Twice the longest clip (effect.json / activate.json, 3 s); clip time follows the clock, so a slow machine drops frames, not time.
 */
export const RECEIVE_PLAY_MAX_MS = 6_000;
/** Minimum time between consecutive pull requests for one chat. */
export const REACT_PULL_MIN_INTERVAL_MS = 100;
/** Most reacts one prefetch of the picker's panel may name (the panel lists 26 builtins). */
export const MAX_PREFETCH_REACTS = 100;
/** A failed pull of a chat on screen is asked again after this long, then twice as long each time (up to REACT_BACKOFF_MAX_MS). */
export const REACT_PULL_RETRY_MS = 1_000;
/** The sender lane waits this long for the priority pull of a reconnect or app start; after it the resend goes out and the pull finishes on its own. */
export const REACT_PULL_TIMEOUT_MS = 5_000;
/** The newest messages of a chat the Page names as in view (<= 200). */
export const REACT_PULL_MAX_MSGS = 200;
/** The Page's view of reactions: the chats open and the messages of each in view. */
export const MAX_REACT_VIEW_CHATS = 20;
export const MAX_REACT_VIEW_MSGS = REACT_PULL_MAX_MSGS;
/** `reactsApplied` events carry one entry per message a log pull applied (a page of 500 rows can touch that many). */
export const MAX_REACT_APPLIED = 5_000;
/** An op the server has not ACKed is dropped after a day, sent or not. */
export const PENDING_REACT_TTL_MS = 86_400_000;
/** Holding a react choice this long sends one tap with the big play (spec 5.5, 6.6 A1 → A2 + A3). */
export const REACT_LONG_PRESS_MS = 400;
/** A press held this long may become a long press: its effect and activate are asked for now, so the rest of the hold covers their download (a quick tap asks for nothing). */
export const REACT_LONG_PRESS_WANT_MS = 150;

/** v1/5: one custom react file (the user decided 10 MB on 26 Nov); SRC/backend proto.MaxReactBytes. */
/** v1/5: an SVG or Lottie react's client-rendered still (Ruling R4); SRC/backend proto.MaxReactStillBytes. */
export const MAX_REACT_STILL_BYTES = 1024 * 1024;
