import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

/** SHA-256 as 64 lowercase hex digits. Synchronous and pure JS, so the desktop process, the Worker and the Page all check a download the same way. */
export const sha256Hex = (bytes: Uint8Array): string => bytesToHex(sha256(bytes));
