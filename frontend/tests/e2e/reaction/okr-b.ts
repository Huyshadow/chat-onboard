import fs from 'node:fs';
import path from 'node:path';

// Helpers of the OKR part B specs (live-o2o-*, live-dal-*). Kept out of live.ts, which part A owns.

/** The web client the specs serve. `scripts/okr-b.sh` builds a private copy (`.run/okr-b/web-client`) so that another runner's `pnpm web:build`
 * (which empties `.run/web-chat/client`) cannot change the files under a running spec; `OKR_WEB_CLIENT` overrides, the shared build is the fallback. */
export function webClientDir(): string {
  const candidates = [process.env.OKR_WEB_CLIENT, '.run/okr-b/web-client', '.run/web-chat/client'].filter((d): d is string => !!d);
  for (const dir of candidates) if (fs.existsSync(path.resolve(dir, 'index.html'))) return path.resolve(dir);
  throw new Error('no web client build: run `bash scripts/okr-b.sh build` (or pnpm web:build)');
}
