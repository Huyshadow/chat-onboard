/**
 * Every sealed column names its table and row in the aad, and a message body also carries the plaintext columns
 * that give it meaning (who sent it, when, the server's id). A ciphertext moved to another row or table, or a
 * row whose plaintext columns were edited, will not open.
 */
export const aad = {
  draft: (convId: number): string => JSON.stringify(['draft', convId]),
  message: (m: { convId: number; serverId: number; sender: string; ts: number; serverMsgId: string }): string =>
    JSON.stringify(['message', m.convId, m.serverId, m.sender, m.ts, m.serverMsgId]),
  messageAttachment: (convId: number, serverId: number): string => JSON.stringify(['message-attachment', convId, serverId]),
  outbox: (clientMsgId: string, convId: number): string => JSON.stringify(['outbox', clientMsgId, convId]),
  outboxAttachment: (clientMsgId: string): string => JSON.stringify(['outbox-attachment', clientMsgId]),
  conversationTitle: (convId: number): string => JSON.stringify(['conversation-title', convId]),
  conversationPeerName: (convId: number): string => JSON.stringify(['conversation-peer-name', convId]),
  memberName: (convId: number, userId: string): string => JSON.stringify(['member-name', convId, userId]),
};
