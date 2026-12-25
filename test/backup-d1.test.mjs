import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  exportSql, verifyDump, expectedTables, expired, backupName, encrypt, runBackup, rcloneDest, readTarget,
} from '../scripts/backup-d1.mjs';

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const ROW = "INSERT INTO ratings VALUES('demo','client-a',4,1000);\n";
const DUMP = 'PRAGMA defer_foreign_keys=TRUE;\n' + SCHEMA + ROW;
const has = (cmd) => !spawnSync(cmd, ['--version']).error;
const reply = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
const ok = (result) => reply({ success: true, errors: [], result });
const DONE = { at_bookmark: 'bm', status: 'complete', result: { filename: 'x.sql', signed_url: 'https://signed.test/x?sig=SECRETSIG' } };

// A scripted Cloudflare: answers in order, recording what was asked.
function fakeFetch(answers) {
  const calls = [];
  const f = async (url, init = {}) => { calls.push({ url: String(url), init }); return answers.shift()(); };
  f.calls = calls;
  return f;
}
const opts = (fetch) => ({ fetch, account: 'acc', database: 'db', token: 'TOKEN', sleep: async () => {} });

test('export polls with the bookmark until the dump is ready, then downloads it', async () => {
  const fetch = fakeFetch([
    () => reply({ success: true, result: { at_bookmark: 'bm', status: 'active' } }, 202),
    () => reply({ success: true, result: { at_bookmark: 'bm', status: 'active' } }, 202),
    () => ok(DONE), () => reply(DUMP),
  ]);
  assert.equal(await exportSql(opts(fetch)), DUMP);
  const bodies = fetch.calls.slice(0, 3).map((c) => JSON.parse(c.init.body));
  assert.deepEqual(bodies[0], { output_format: 'polling' });
  assert.deepEqual(bodies[2], { output_format: 'polling', current_bookmark: 'bm' });
});

test('the API token is not sent to the download host', async () => {
  const fetch = fakeFetch([() => ok(DONE), () => reply(DUMP)]);
  await exportSql(opts(fetch));
  assert.match(fetch.calls[0].init.headers.authorization, /TOKEN/);
  assert.doesNotMatch(JSON.stringify(fetch.calls[1]), /TOKEN/);
});

test('export failures are errors, and never print the token or the signed URL', async () => {
  const cases = [
    [() => reply({ success: false, result: null, errors: [{ code: 10000, message: 'Authentication error' }] }, 403)],
    [() => ok({ at_bookmark: 'bm', status: 'error', error: 'boom' })],
    [() => ok(DONE), () => reply('denied', 403)],
    [() => reply('<html>bad gateway</html>', 502)],
  ];
  for (const answers of cases) {
    await assert.rejects(exportSql(opts(fakeFetch(answers))), (e) => {
      assert.doesNotMatch(e.message, /TOKEN|SECRETSIG/);
      return true;
    });
  }
});

test('export gives up instead of polling for ever', async () => {
  const fetch = async () => reply({ success: true, result: { at_bookmark: 'bm', status: 'active' } }, 202);
  await assert.rejects(exportSql({ ...opts(fetch), maxPolls: 5 }), /not finish/);
});

test('the expected tables come from schema.sql', () => {
  assert.deepEqual(expectedTables(SCHEMA).sort(),
    ['comments', 'handoff_messages', 'handoff_recordings', 'handoffs', 'ratings', 'writes']);
});

test('a good dump is restored and counted', () => {
  assert.equal(verifyDump(DUMP, expectedTables(SCHEMA)).ratings, 1);
});

test('truncated, incomplete or empty dumps are refused', () => {
  const tables = expectedTables(SCHEMA);
  assert.throws(() => verifyDump(DUMP.slice(0, -12), tables));
  assert.throws(() => verifyDump('CREATE TABLE ratings (a);', tables), /missing/);
  assert.throws(() => verifyDump(SCHEMA, tables), /no rows/);
  assert.throws(() => verifyDump('', tables));
});

test('a restore error does not quote the data', () => {
  const bad = SCHEMA + "INSERT INTO ratings VALUES('private-text', oops);";
  assert.throws(() => verifyDump(bad, expectedTables(SCHEMA)), (e) => !/private-text/.test(e.message));
});

test('only our own backups older than 12 weeks expire', () => {
  const now = new Date('2030-06-30T05:00:00Z');
  const names = ['habeas-api-2030-06-30.sql.age', 'habeas-api-2030-04-07.sql.age', 'habeas-api-2030-04-06.sql.age',
    'habeas-api-2029-01-01.sql.age', 'notes-2020-01-01.txt', 'habeas-api-2020-01-01.sql.age.bak'];
  assert.deepEqual(expired(names, now), ['habeas-api-2030-04-06.sql.age', 'habeas-api-2029-01-01.sql.age']);
  assert.equal(backupName(now), names[0]);
});

function harness(over = {}) {
  const log = [];
  const files = new Map([['habeas-api-2020-01-01.sql.age', 10]]);
  const deps = {
    now: new Date('2030-06-30T05:00:00Z'), tables: expectedTables(SCHEMA), log: (m) => log.push(m),
    getDump: async () => DUMP,
    encrypt: async (s) => { log.push('encrypt'); return Buffer.from('enc' + s.length); },
    dest: {
      put: async (n, b) => { log.push('put'); files.set(n, b.length); },
      size: async (n) => files.get(n), list: async () => [...files.keys()],
      remove: async (n) => { log.push('remove'); files.delete(n); },
    },
    ping: async () => log.push('ping'), ...over,
  };
  return { deps, log, files };
}

test('a run uploads, then prunes, then pings', async () => {
  const { deps, log, files } = harness();
  await runBackup(deps);
  assert.deepEqual(log.filter((m) => ['encrypt', 'put', 'remove', 'ping'].includes(m)), ['encrypt', 'put', 'remove', 'ping']);
  assert.deepEqual([...files.keys()], ['habeas-api-2030-06-30.sql.age']);
});

test('a failed run deletes nothing and does not ping', async () => {
  const bad = [
    { getDump: async () => 'garbage' },
    { encrypt: async () => { throw new Error('age'); } },
    { dest: { ...harness().deps.dest, size: async () => 3 } }, // stored size differs from what was sent
  ];
  for (const over of bad) {
    const { deps, log, files } = harness(over);
    await assert.rejects(runBackup(deps));
    assert.ok(!log.includes('ping') && !log.includes('remove'));
    assert.ok(files.has('habeas-api-2020-01-01.sql.age'));
  }
});

test('account and database come from wrangler.toml', () => {
  const t = readTarget(readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8'));
  assert.match(t.account, /^[0-9a-f]{32}$/);
  assert.match(t.database, /^[0-9a-f-]{36}$/);
});

test('age: what is encrypted decrypts with the private key, and only then', { skip: !has('age') && 'age not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bk-'));
  try {
    const key = spawnSync('age-keygen', [], { encoding: 'utf8' });
    const recipient = /public key: (age1\S+)/.exec(key.stdout + key.stderr)[1];
    writeFileSync(join(dir, 'k'), key.stdout, { mode: 0o600 });
    const enc = await encrypt(DUMP, recipient);
    assert.ok(!enc.includes('client-a'));
    const dec = spawnSync('age', ['-d', '-i', join(dir, 'k')], { input: enc });
    assert.equal(dec.stdout.toString(), DUMP);
    await assert.rejects(encrypt(DUMP, 'age1notakey'));
  } finally { rmSync(dir, { recursive: true }); }
});

test('rclone destination: put, size, list and remove', { skip: !has('rclone') && 'rclone not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bk-'));
  try {
    const d = rcloneDest(join(dir, 'new', 'folder'));
    await d.put('a.age', Buffer.from([0, 255, 10, 13]));
    assert.equal(await d.size('a.age'), 4);
    assert.deepEqual(await d.list(), ['a.age']);
    await d.remove('a.age');
    assert.deepEqual(readdirSync(join(dir, 'new', 'folder')), []);
    await assert.rejects(rcloneDest('no-such-remote-xyz:dir').list());
  } finally { rmSync(dir, { recursive: true }); }
});

test('the whole program, as systemd runs it, against a fake Cloudflare', { skip: !(has('age') && has('rclone')) && 'needs age and rclone' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'bk-'));
  try {
    const key = spawnSync('age-keygen', [], { encoding: 'utf8' });
    writeFileSync(join(dir, 'k'), key.stdout, { mode: 0o600 });
    writeFileSync(join(dir, 'token'), 'TOKEN\n');
    writeFileSync(join(dir, 'fake.mjs'), `
      globalThis.fetch = async (url, init = {}) => {
        url = String(url);
        if (url.includes('/export')) return new Response(${JSON.stringify(JSON.stringify({ success: true, result: DONE }))});
        if (url.startsWith('https://signed.test/')) return new Response(${JSON.stringify(DUMP)});
        if (url.startsWith('https://kuma.test/')) { console.log('PINGED', init.method, url); return new Response('ok'); }
        throw new Error('unexpected request');
      };`);
    const go = (extra) => spawnSync(process.execPath,
      ['--import', join(dir, 'fake.mjs'), new URL('../scripts/backup-d1.mjs', import.meta.url).pathname],
      { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, BACKUP_TOKEN_FILE: join(dir, 'token'),
        BACKUP_AGE_RECIPIENT: /public key: (age1\S+)/.exec(key.stdout + key.stderr)[1],
        BACKUP_DEST: join(dir, 'out'), BACKUP_PING_URL: 'https://kuma.test/push', ...extra } });
    const good = go({});
    assert.equal(good.status, 0, good.stderr);
    // POST: a proxy in front of the monitor may answer a GET from its cache, and the ping never arrives.
    assert.match(good.stdout, /PINGED POST https:\/\/kuma\.test\/push\?status=up&msg=OK\n/);
    assert.doesNotMatch(good.stdout + good.stderr, /TOKEN|SECRETSIG|client-a/);
    const [name] = readdirSync(join(dir, 'out'));
    assert.equal(spawnSync('age', ['-d', '-i', join(dir, 'k'), join(dir, 'out', name)]).stdout.toString(), DUMP);
    const bad = go({ BACKUP_AGE_RECIPIENT: '' });
    assert.equal(bad.status, 1);
    assert.doesNotMatch(bad.stdout, /PINGED/);
  } finally { rmSync(dir, { recursive: true }); }
});
