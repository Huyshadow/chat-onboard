import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_REACT_STILL_BYTES } from '@shared/limits';
import { checkReact, sniffReact, stillPathOf } from '@chat/application/react-uploads';
import { SessionFailure } from '@chat/application/session';
import type { SessionWiringDeps } from '@chat/session-wiring';
import type { MediaClient, MediaClientOptions } from './media-api';
import { readChunk } from './read-chunks';
import type { UploadOptions } from './uploader';

interface Deps {
  makeMedia(opts: MediaClientOptions): MediaClient;
  upload(opts: UploadOptions): Promise<{ mediaId: string }>;
  hash(file: string): Promise<string>;
  getToken(): Promise<string>;
}

const reactStillsDir = (chatDir: string): string => path.join(chatDir, 'react-stills');

export function createDesktopReactFiles(deps: Deps): NonNullable<SessionWiringDeps['reactFiles']> {
  async function discard({ filePath }: { filePath: string | null }) {
    if (filePath !== null) await Promise.all([filePath, stillPathOf(filePath)].map((file) => fs.rm(file, { force: true })));
  }

  return {
    async stage(pick, identity) {
      const directory = identity.reactUploadDir;
      if (!directory) throw new SessionFailure('unavailable');
      const { name, size, bytes, still, replacesKey } = pick;
      let head = bytes.subarray(0, 16);
      const kind = sniffReact(head);
      if (kind === 'lottie' && (!still || still.byteLength > MAX_REACT_STILL_BYTES || sniffReact(still.subarray(0, 16)) !== 'png')) {
        head = new Uint8Array();
      }
      const metadata = { name, size, head, ...(replacesKey !== undefined && { replacesKey }) };
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (checkReact(metadata)) return { ...metadata, filePath: null, sha256 };

      const filePath = path.join(directory, crypto.randomUUID());
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        await fs.writeFile(filePath, bytes, { flag: 'wx', mode: 0o600 });
        if (kind === 'lottie' && still) await fs.writeFile(stillPathOf(filePath), still, { flag: 'wx', mode: 0o600 });
      } catch (err) {
        await discard({ filePath }).catch(() => undefined);
        throw err;
      }
      return { ...metadata, filePath, sha256 };
    },

    discard,

    async upload(row, base, identity, signal) {
      const file = row.filePath;
      if (!file || !identity.reactUploadDir || path.dirname(file) !== identity.reactUploadDir) throw new Error('Invalid kept react file');
      const api = deps.makeMedia({ base, user: identity.user, device: identity.device, token: deps.getToken, signal });
      const send = async (filename: string, sha256: string) => {
        const size = (await fs.stat(filename)).size;
        const { bytes } = await readChunk(filename, { index: 0, start: 0, end: Math.min(16, size) });
        const kind = sniffReact(bytes);
        if (!kind) throw new Error('Invalid kept react format');
        const mime = kind === 'png' ? 'image/png' : kind === 'gif' ? 'image/gif' : 'application/json';
        const { mediaId } = await deps.upload({
          file: { size, sha256, mime, name: `react.${kind === 'lottie' ? 'json' : kind}`, purpose: 'react' },
          api, read: (range) => readChunk(filename, range), signal,
        });
        return { mediaId, kind };
      };
      const { mediaId, kind } = await send(file, row.sha256);
      if (kind !== 'lottie') return { mediaId };
      const still = stillPathOf(file);
      return { mediaId, stillMediaId: (await send(still, await deps.hash(still))).mediaId };
    },

    async saveStill(identity, mediaId, bytes) {
      if (!identity.reactUploadDir) throw new SessionFailure('unavailable');
      const directory = reactStillsDir(path.dirname(identity.reactUploadDir));
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const target = path.join(directory, mediaId);
      const temp = `${target}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
      try {
        await fs.rename(temp, target);
      } finally {
        await fs.rm(temp, { force: true });
      }
    },
  };
}
