import { z } from 'zod';
import { CHAT_NAME_PATTERN, MAX_CLIENT_MSG_ID, SHA256_PATTERN } from '../limits';

/** A chat user or device name: it becomes part of a folder name, so the alphabet is closed. */
export const ChatName = z.string().regex(CHAT_NAME_PATTERN, 'lowercase letters, digits, . _ -');
export const Sha256Hex = z.string().regex(SHA256_PATTERN);
export const ConvId = z.number().int().positive();
export const ClientMsgId = z.string().max(MAX_CLIENT_MSG_ID);
