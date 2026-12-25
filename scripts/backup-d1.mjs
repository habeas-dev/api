#!/usr/bin/env node
// Weekly encrypted backup of the D1 database, kept outside Cloudflare.
//
//   export (Cloudflare API) → restore in memory and check → encrypt (age) → store (rclone) → prune → ping
//
// The dump holds contributors' recordings and messages, so its plaintext lives only in this process's
// memory: it is never written to disk or logged. Encryption uses a PUBLIC key: this machine can make
// backups but cannot open them. Nothing old is deleted until the new backup is stored, and the ping goes
// out last, so any failure shows up as a missing ping. Setup and restore: README.md → Backups.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const KEEP_DAYS = 12 * 7;
const NAME_RE = /^habeas-api-(\d{4}-\d{2}-\d{2})\.sql\.age$/;
const NET_TIMEOUT = 60_000;

export const backupName = (now) => `habeas-api-${now.toISOString().slice(0, 10)}.sql.age`;

export function expired(names, now) {
  const cutoff = new Date(now.getTime() - KEEP_DAYS * 86400_000).toISOString().slice(0, 10);
  return names.filter((n) => { const m = NAME_RE.exec(n); return m && m[1] < cutoff; });
}

export function readTarget(toml) {
  const get = (k) => {
    const m = new RegExp(`^${k}\\s*=\\s*"([^"]+)"`, 'm').exec(toml);
    if (!m) throw new Error(`${k} not found in wrangler.toml`);
    return m[1];
  };
  return { account: get('account_id'), database: get('database_id') };
}

export const expectedTables = (schema) =>
  [...schema.matchAll(/^CREATE TABLE IF NOT EXISTS (\w+)/gm)].map((m) => m[1]);

// Cloudflare cancels an export that is not polled, and hands back a signed URL when it is done.
export async function exportSql({ fetch, account, database, token, sleep, maxPolls = 150 }) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/export`;
  let bookmark;
  for (let i = 0; i < maxPolls; i++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ output_format: 'polling', ...(bookmark && { current_bookmark: bookmark }) }),
      signal: AbortSignal.timeout(NET_TIMEOUT),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || !body.success) {
      const why = (body && body.errors || []).map((e) => `${e.code} ${e.message}`).join('; ');
      throw new Error(`export failed: HTTP ${res.status} ${why}`.trim());
    }
    const r = body.result;
    if (r.status === 'error') throw new Error(`export failed: ${r.error}`);
    if (r.status === 'complete') {
      const file = await fetch(r.result.signed_url, { signal: AbortSignal.timeout(NET_TIMEOUT) });
      if (!file.ok) throw new Error(`download failed: HTTP ${file.status}`);
      return file.text();
    }
    bookmark = r.at_bookmark;
    await sleep(2000);
  }
  throw new Error('the export did not finish in time');
}

// A backup nobody has restored is a guess: rebuild the database from the dump and count.
export function verifyDump(sql, tables) {
  const db = new DatabaseSync(':memory:');
  try {
    // SQLite's own message can quote the offending token, i.e. somebody's data: report only the code.
    try { db.exec(sql); } catch (e) { throw new Error(`the dump does not restore (SQLite error ${e.errcode ?? 'unknown'})`); }
    const present = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    const missing = tables.filter((t) => !present.has(t));
    if (missing.length) throw new Error(`the dump is missing tables: ${missing.join(', ')}`);
    const counts = Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n]));
    if (!Object.values(counts).some((n) => n > 0)) throw new Error('the dump has no rows at all');
    return counts;
  } finally { db.close(); }
}

function run(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = []; const err = [];
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.stdin.on('error', () => {}); // the child died early: its exit code tells
    p.on('error', (e) => reject(new Error(`${cmd}: ${e.message}`)));
    p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out))
      : reject(new Error(`${cmd} exited with ${code}: ${Buffer.concat(err).toString().trim().slice(0, 500)}`))));
    p.stdin.end(input);
  });
}

export async function encrypt(plain, recipient) {
  const out = await run('age', ['-r', recipient], plain);
  if (!out.subarray(0, 21).equals(Buffer.from('age-encryption.org/v1'))) throw new Error('age returned something else');
  return out;
}

// `base` is any rclone path: "dropbox:Backups/habeas-api", or a plain local folder.
export function rcloneDest(base) {
  const at = (n) => `${base.replace(/\/$/, '')}/${n}`;
  const lsf = async (format) => (await run('rclone', ['lsf', '--files-only', '--format', format, base]))
    .toString().split('\n').filter(Boolean);
  return {
    put: (name, bytes) => run('rclone', ['rcat', at(name)], bytes),
    size: async (name) => {
      const row = (await lsf('sp')).find((l) => l.slice(l.indexOf(';') + 1) === name);
      return row === undefined ? undefined : Number(row.slice(0, row.indexOf(';')));
    },
    list: () => lsf('p'),
    remove: (name) => run('rclone', ['deletefile', at(name)]),
  };
}

export async function runBackup({ now, tables, getDump, encrypt, dest, ping, log }) {
  const sql = await getDump();
  const counts = verifyDump(sql, tables);
  log(`dump ok: ${Object.entries(counts).map(([t, n]) => `${t}=${n}`).join(' ')}`);
  const bytes = await encrypt(sql);
  const name = backupName(now);
  await dest.put(name, bytes);
  const stored = await dest.size(name);
  if (stored !== bytes.length) throw new Error(`stored ${stored} bytes, expected ${bytes.length}`);
  log(`stored ${name} (${bytes.length} bytes)`);
  for (const old of expired(await dest.list(), now)) { await dest.remove(old); log(`expired ${old}`); }
  await ping();
}

async function main() {
  const need = (k) => { if (!process.env[k]) throw new Error(`${k} is not set`); return process.env[k]; };
  const file = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const token = readFileSync(need('BACKUP_TOKEN_FILE'), 'utf8').trim();
  const recipient = need('BACKUP_AGE_RECIPIENT');
  const pingUrl = process.env.BACKUP_PING_URL;
  await runBackup({
    now: new Date(),
    tables: expectedTables(file('../schema.sql')),
    log: console.log,
    getDump: () => exportSql({
      fetch, token, ...readTarget(file('../wrangler.toml')), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    }),
    encrypt: (sql) => encrypt(sql, recipient),
    dest: rcloneDest(need('BACKUP_DEST')),
    ping: async () => {
      if (!pingUrl) return console.log('no BACKUP_PING_URL: nobody will notice if this stops running');
      const url = new URL(pingUrl);
      url.searchParams.set('status', 'up');
      url.searchParams.set('msg', 'OK');
      // POST, not GET: a proxy in front of the monitor may answer a GET from its cache.
      const res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(NET_TIMEOUT) });
      if (!res.ok) throw new Error(`backup stored, but the ping failed: HTTP ${res.status}`);
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`✗ ${e.message}`); process.exitCode = 1; });
}
