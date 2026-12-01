import { chatDiscard, chatHistory, chatMarkRead, chatReceipts, chatReact, chatClearReacts, chatMarkReactionPlayed, chatRetry, chatSend } from './channels/chat';

// The renderer ↔ chat process port. Main brokers it (chat:openPort, chat:port) and is then off the path for
// these calls. Reads go over the DAL port; attach, saveAttachment, configure and status stay on IPC.
export const PORT_CHANNELS = [chatSend, chatMarkRead, chatReceipts, chatHistory, chatReact, chatClearReacts, chatMarkReactionPlayed, chatDiscard, chatRetry] as const;
export type PortChannel = (typeof PORT_CHANNELS)[number];
export type PortChannelName = PortChannel['name'];
