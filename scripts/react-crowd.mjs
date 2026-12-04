#!/usr/bin/env node
// 49 members of one group tap reactions on ONE message through the real client wire (protocol PROTO, default 11: HELLO, then REACT
// batches of up to 12 taps, one batch in flight per chat, a flush every 500 ms), against the CS on 127.0.0.1:7001. It gives a viewer page and an
// offline device a real crowd. Needs the ./run.sh stack and the named users from ./scripts/seed-named-users.sh. The group and the
// message come from the caller:
//   CONV=3 SERVER_ID=1 MEMBERS=49 TAPS=20 node scripts/react-crowd.mjs
// MEMBERS x TAPS taps in all (default 49 x 20 = 980). A batch answered rate_limited or retry is resent whole, with the SAME
// client_react_ids, after retry_after_ms, so a tap is still counted once. Members are the 2nd.. rows of named-users.csv (the 1st,
// alice, is the author and the live viewer). Tokens are minted from backend/.env and never printed. Prints one JSON summary line.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONV = Number(process.env.CONV ?? 3);
const SERVER_ID = Number(process.env.SERVER_ID ?? 1);
const MEMBERS = Number(process.env.MEMBERS ?? 49);
const TAPS = Number(process.env.TAPS ?? 20);
const FLUSH_MS = Number(process.env.FLUSH_MS ?? 500);
const PROTO = Number(process.env.PROTO ?? 11);
const BATCH_MAX = 12;
const CS = (process.env.CS ?? '127.0.0.1:7001').split(':');
// The default catalogue: every member taps a random one, the worst case for a client that only merges the same react.
const KEYS = ['like', 'heart', 'haha', 'wow', 'sad', 'angry'];
const T = { hello: 1, helloOk: 2, error: 13, react: 30, reactAckBatch: 31 };

const ENV_FILE = process.env.CHAT_ENV_FILE ?? path.join(ROOT, 'backend/.env');
const env = Object.fromEntries(readFileSync(ENV_FILE, 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const logins = readFileSync(path.join(ROOT, 'backend/.run/named-users.csv'), 'utf8').split('\n').slice(1).filter(Boolean).map((l) => l.split(',')[0]);
const users = logins.slice(1, 1 + MEMBERS);
if (users.length < MEMBERS) throw new Error(`named-users.csv has ${users.length} members after the author, need ${MEMBERS}`);

const token = (user, device) => execFileSync(path.join(ROOT, 'backend/bin/chat'), ['token', '-user', user, '-device', device, '-ttl', '30m'], { env: { ...process.env, ...env } }).toString().trim();
const frame = (type, obj) => {
  const body = Buffer.from(JSON.stringify(obj));
  const head = Buffer.alloc(5);
  head.writeUInt32BE(body.length + 1, 0);
  head[4] = type;
  return Buffer.concat([head, body]);
};

const stats = { batches: 0, ok: 0, rejected: 0, rateLimited: 0, retried: 0, errors: 0 };
const rejectCodes = {};
const ackMs = [];

function member(user) {
  return new Promise((resolve, reject) => {
    const device = `crowd-${user}`;
    const sock = net.connect({ host: CS[0], port: Number(CS[1]) });
    let buf = Buffer.alloc(0);
    const taps = Array.from({ length: TAPS }, () => ({ client_react_id: randomUUID(), emoji: KEYS[Math.floor(Math.random() * KEYS.length)], op: 'add', msg: SERVER_ID }));
    let inflight = null;
    let sentAt = 0;
    const flush = () => {
      if (!inflight) {
        if (!taps.length) { sock.end(); resolve(user); return; }
        inflight = { conv: CONV, ops: taps.splice(0, BATCH_MAX) };
      }
      stats.batches += 1;
      sentAt = Date.now();
      sock.write(frame(T.react, inflight));
    };
    sock.on('error', reject);
    sock.on('connect', () => sock.write(frame(T.hello, { v: PROTO, user, device, token: token(user, device), pts: 0 })));
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 5) {
        const len = buf.readUInt32BE(0);
        if (buf.length < 4 + len) break;
        const type = buf[4];
        const msg = len > 1 ? JSON.parse(buf.subarray(5, 4 + len).toString()) : {};
        buf = buf.subarray(4 + len);
        if (type === T.helloOk) setTimeout(flush, Math.random() * FLUSH_MS);
        else if (type === T.reactAckBatch && inflight) {
          ackMs.push(Date.now() - sentAt);
          const st = String(msg.status ?? '').toUpperCase();
          if (st === 'RATE_LIMITED' || st === 'RETRY') {
            if (st === 'RATE_LIMITED') stats.rateLimited += 1; else stats.retried += 1;
            setTimeout(flush, Math.max(msg.retry_after_ms ?? 0, 50));
          } else {
            const rejected = msg.rejected ?? [];
            for (const r of rejected) { stats.rejected += 1; rejectCodes[r.code] = (rejectCodes[r.code] ?? 0) + 1; }
            stats.ok += (msg.ids ?? inflight.ops).length - rejected.length;
            inflight = null;
            setTimeout(flush, FLUSH_MS);
          }
        } else if (type === T.error) {
          stats.errors += 1;
          if (!inflight) reject(new Error(`${user}: ${msg.code} ${msg.message ?? ''}`));
        }
      }
    });
  });
}

const t0 = Date.now();
await Promise.all(users.map(member));
const sorted = [...ackMs].sort((a, b) => a - b);
const pct = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);
console.log(JSON.stringify({ members: users.length, taps: users.length * TAPS, ...stats, rejectCodes, ack_ms: { n: sorted.length, p50: pct(0.5), p95: pct(0.95), max: sorted.at(-1) ?? null }, ms: Date.now() - t0 }));
