// Merges a rerun into a full matrix run, for the cells whose spread between runs was over 10% (prompt step 6: rerun that cell).
//   node merge.mjs --base=bench-results/raw-<full>.json --over=bench-results/raw-<rerun>.json [--out=bench-results/raw-final-<time>.json]
// Page cells: the rerun's scenarios (e.g. baseline, smooth, tap) replace the base cell's, matched by profile × renderer × run; the
// base keeps the rest (scale, leak). Sync cells: the rerun's cell replaces the base's. Each merged cell names its sources in `from`,
// and the merged file names both raws, so every number goes back to a raw file. Nothing is dropped: both raws stay as they are.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const baseFile = arg('base');
const overFile = arg('over');
if (!baseFile || !overFile) { console.error('merge: --base and --over are required'); process.exit(2); }
const base = JSON.parse(readFileSync(baseFile, 'utf8'));
const over = JSON.parse(readFileSync(overFile, 'utf8'));
const PAGE = ['baseline', 'smooth', 'scale', 'leak', 'tap'];
const id = (c) => `${c.mode}:${c.renderer}:${c.profile}:r${c.run}`;
const overBy = new Map(over.cells.filter((c) => c.status === 'ok').map((c) => [id(c), c]));

let replaced = 0;
const cells = base.cells.map((c) => {
  const o = overBy.get(id(c));
  if (!o) return { ...c, from: { [path.basename(baseFile)]: c.scenarios } };
  replaced += 1;
  if (c.mode === 'sync') return { ...o, from: { [path.basename(overFile)]: o.scenarios } };
  const fromOver = o.scenarios.filter((s) => PAGE.includes(s));
  const merged = { ...c, env: o.env };
  for (const s of fromOver) merged[s] = o[s];
  const scenarios = [...new Set([...c.scenarios, ...fromOver])];
  return { ...merged, scenarios, key: `${id(c)}:${scenarios.join('+')}`, status: c.status === 'ok' ? 'ok' : o.status,
    from: { [path.basename(baseFile)]: c.scenarios.filter((s) => !fromOver.includes(s)), [path.basename(overFile)]: fromOver } };
});
const out = path.resolve(arg('out') ?? path.join(path.dirname(baseFile), `raw-final-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`));
writeFileSync(out, `${JSON.stringify({ ...base, mergedFrom: [path.basename(baseFile), path.basename(overFile)], updatedAt: new Date().toISOString(), cells }, null, 2)}\n`);
console.log(`merge: ${replaced}/${cells.length} cells took the rerun's scenarios → ${out}`);
