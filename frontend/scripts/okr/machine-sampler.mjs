// The machine's load during an OKR run, once a second, so a slow second can be told apart from a slow app: an app that does the same
// small work can still miss frames when every core is taken (its compositor, GPU process and the WindowServer wait for a core, and
// the page's long-task probe cannot see waiting). common.sh starts it with the run and stops it at the end.
//   node scripts/okr/machine-sampler.mjs <out.ndjson>
// One line a second: { at (epoch ms), busy (% of all cores busy over the last second), load1, cores, top: [[process, %cpu], ...5] }.
// load1 counts threads waiting for the disk too: Spotlight indexing a fresh build can hold it at 14 on 8 cores with the CPU 30% busy.
// Plain Node, no dependency; `ps` is the macOS/Linux one.
import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import path from 'node:path';

const out = process.argv[2];
if (!out) { console.error('usage: machine-sampler.mjs <out.ndjson>'); process.exit(2); }
mkdirSync(path.dirname(out), { recursive: true });

const totals = () => cpus().reduce((a, c) => { const t = c.times; a.idle += t.idle; a.all += t.user + t.nice + t.sys + t.idle + t.irq; return a; }, { idle: 0, all: 0 });

/** The five busiest processes by name (a name's processes added up), from one `ps` snapshot. */
const top = () => new Promise((resolve) => {
  execFile('ps', ['-Ao', 'pcpu=,comm='], { maxBuffer: 4 << 20 }, (err, stdout) => {
    if (err) { resolve([]); return; }
    const by = new Map();
    for (const line of stdout.split('\n')) {
      const m = /^\s*([\d.]+)\s+(.+)$/.exec(line);
      if (!m) continue;
      const name = path.basename(m[2].trim()).slice(0, 40);
      by.set(name, (by.get(name) ?? 0) + Number(m[1]));
    }
    resolve([...by].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, p]) => [n, Math.round(p)]));
  });
});

let prev = totals();
setInterval(async () => {
  const now = totals();
  const all = now.all - prev.all;
  const busy = all > 0 ? Math.round((1 - (now.idle - prev.idle) / all) * 100) : 0;
  prev = now;
  const row = { at: Date.now(), busy, load1: Math.round(loadavg()[0] * 10) / 10, cores: cpus().length, top: await top() };
  appendFileSync(out, `${JSON.stringify(row)}\n`);
}, 1000);
