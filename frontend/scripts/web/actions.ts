import { z } from 'zod';
import { ChatServer, ChatUser, chatSend } from '../../src/shared/ipc/channels/chat';
import { ClientMsgId } from '../../src/shared/ipc/primitives';

export const WebChatAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('configure'), user: ChatUser, server: ChatServer }).strict(),
  chatSend.request.extend({ type: z.literal('send') }),
  z.object({ type: z.literal('retry'), clientMsgId: ClientMsgId }).strict(),
  z.object({ type: z.literal('signOut') }).strict(),
]);
