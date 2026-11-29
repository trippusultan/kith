import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../../../server/index.js';
import { HttpError } from '../../../server/rest.js';
import { sniff, sanitizeFilename, boundaryOf, readMultipart } from '../../../server/features/uploads.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

test('sniff decides from magic bytes only', () => {
  assert.equal(sniff(PNG), 'image/png');
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniff(Buffer.from('GIF87a....')), 'image/gif');
  assert.equal(sniff(Buffer.from('RIFF\0\0\0\0WEBPxx')), 'image/webp');
  assert.equal(sniff(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), 'application/octet-stream');
  assert.equal(sniff(Buffer.alloc(0)), 'application/octet-stream');
});

test('sanitizeFilename removes separators and controls, caps at 128 keeping the extension', () => {
  assert.equal(sanitizeFilename('../../a\\b/c.txt'), '....abc.txt');
  assert.equal(sanitizeFilename('a\u0000b\nc‮.png'), 'abc.png');
  assert.equal(sanitizeFilename('///'), 'file');
  const long = sanitizeFilename('x'.repeat(300) + '.tar.gz');
  assert.equal(long.length, 128); assert.ok(long.endsWith('.gz'));
  assert.ok(sanitizeFilename('\u{1F600}'.repeat(100)).length <= 128);
});

test('boundaryOf reads plain and quoted boundaries', () => {
  assert.equal(boundaryOf('multipart/form-data; boundary=abc123'), 'abc123');
  assert.equal(boundaryOf('multipart/form-data; charset=utf-8; boundary="a b"'), 'a b');
  assert.equal(boundaryOf('application/json'), null);
  assert.equal(boundaryOf(undefined), null);
});

// Sends a hand-built body in tiny chunks so every boundary/header split point is exercised.
function parseVia(body, chunk, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-mp-'));
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      readMultipart(req, { HttpError, dir, maxFile: 1000, maxTotal: 5000, maxFiles: 2, tooBig: () => new HttpError(413, 'payload_too_large', 'big'), ...opts })
        .then((out) => { res.end('ok'); resolve({ out, dir, server }); })
        .catch((err) => { res.end('no'); resolve({ err, dir, server }); });
    }).listen(0, () => {
      const req = http.request({ port: server.address().port, method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=XyZ' } }, (r) => r.resume());
      req.on('error', () => {});
      let i = 0;
      const next = () => { if (i >= body.length) return req.end(); req.write(body.subarray(i, i + chunk)); i += chunk; setImmediate(next); };
      next();
    });
  });
}
const part = (head, data) => Buffer.concat([Buffer.from(`--XyZ\r\n${head}\r\n\r\n`), data, Buffer.from('\r\n')]);
const done = ({ dir, server }) => { server.close(); server.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); };

test('parser is binary safe and chunk-size independent', async () => {
  const bin = Buffer.alloc(300); for (let i = 0; i < 300; i++) bin[i] = i % 256;
  const tricky = Buffer.concat([bin, Buffer.from('\r\n--Xy not a boundary\r\n'), bin]);
  const body = Buffer.concat([
    Buffer.from('preamble junk\r\n'),
    part('Content-Disposition: form-data; name="name"', Buffer.from('héllo')),
    part('Content-Disposition: form-data; name="file"; filename="a b.bin"\r\nContent-Type: x/y', tricky),
    Buffer.from('--XyZ--\r\nepilogue'),
  ]);
  for (const chunk of [1, 3, 7, 64, 100000]) {
    const r = await parseVia(body, chunk);
    assert.ok(!r.err, `chunk ${chunk}: ${r.err?.message}`);
    assert.equal(r.out.fields.name, 'héllo');
    assert.equal(r.out.files.length, 1);
    assert.equal(r.out.files[0].filename, 'a b.bin');
    assert.deepEqual(fs.readFileSync(r.out.files[0].tmp), tricky, `chunk ${chunk}`);
    done(r);
  }
});

// Regression: a file bigger than the write stream's 16 KB buffer that arrives in one read used to pause the request
// forever (the stream was ended before it could emit 'drain'), so 16-64 KB uploads such as cropped banners never finished.
test('parser finishes files over the write buffer that arrive in one read', async () => {
  for (const size of [16 * 1024 + 1, 20000, 40000, 60000]) {
    const data = Buffer.alloc(size); for (let i = 0; i < size; i++) data[i] = (i * 31) % 256;
    const body = Buffer.concat([part('Content-Disposition: form-data; name="file"; filename="b.webp"', data), Buffer.from('--XyZ--\r\n')]);
    const r = await Promise.race([
      parseVia(body, body.length, { maxFile: 1 << 20, maxTotal: 2 << 20 }),
      new Promise((resolve) => setTimeout(() => resolve({ hung: true }), 3000)),
    ]);
    assert.ok(!r.hung, `${size} bytes: the upload never finished`);
    assert.ok(!r.err, `${size} bytes: ${r.err?.message}`);
    assert.deepEqual(fs.readFileSync(r.out.files[0].tmp), data, `${size} bytes stored intact`);
    done(r);
  }
});

test('parser enforces caps and shape, and leaves no temp files', async () => {
  const file = (n, size) => part(`Content-Disposition: form-data; name="file"; filename="${n}"`, Buffer.alloc(size, 1));
  const end = Buffer.from('--XyZ--\r\n');
  let r = await parseVia(Buffer.concat([file('big', 1001), end]), 500);
  assert.equal(r.err?.status, 413); assert.deepEqual(fs.readdirSync(r.dir).filter((f) => f.endsWith('.part')), []); done(r);
  r = await parseVia(Buffer.concat([file('a', 1), file('b', 1), file('c', 1), end]), 50);
  assert.equal(r.err?.error, 'too_many_files'); done(r);
  r = await parseVia(Buffer.concat([file('a', 10)]), 50); // no closing delimiter
  assert.equal(r.err?.error, 'invalid_request'); done(r);
  r = await parseVia(Buffer.concat([file('a', 3000), file('b', 3000)]), 4096); // over the total cap
  assert.equal(r.err?.status, 413); done(r);
});

test('end to end: upload, attach, download, cascade removes the file', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-up-'));
  const app = createApp({ dbFile: ':memory:', dataDir, features: ['uploads', 'emoji'] });
  await new Promise((r) => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const api = async (method, p, token, body) => {
    const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) }, body: body instanceof FormData ? body : body && JSON.stringify(body) });
    const t = await res.text(); return { status: res.status, body: t ? JSON.parse(t) : null };
  };
  try {
    const { body: reg } = await api('POST', '/api/auth/register', null, { username: 'ann', password: 'password-ann' });
    const g = (await api('POST', '/api/guilds', reg.token, { name: 'G' })).body;
    const ch = (await api('GET', `/api/guilds/${g.id}/channels`, reg.token)).body[0];
    const fd = new FormData(); fd.append('file', new Blob([PNG]), 'x.png');
    const up = await api('POST', `/api/channels/${ch.id}/attachments`, reg.token, fd);
    assert.equal(up.status, 201);
    const [att] = up.body;
    const msg = await api('POST', `/api/channels/${ch.id}/messages`, reg.token, { content: '', attachment_ids: [att.id] });
    assert.equal(msg.status, 201); assert.deepEqual(msg.body.attachments, [att]);
    const file = path.join(dataDir, 'uploads', att.id);
    assert.ok(fs.existsSync(file));
    const dl = await fetch(base + att.url);
    assert.equal(dl.headers.get('content-type'), 'image/png'); await dl.arrayBuffer();
    app.store.deleteGuild(g.id);
    app.bus.emit('dispatch', { t: 'GUILD_DELETE', d: { id: g.id }, user_ids: [] });
    for (let i = 0; i < 60 && fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(!fs.existsSync(file), 'orphan file swept');
  } finally { app.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});

import { sweep } from '../../../server/features/uploads.js';

test('S8b: a body whose declared length cannot fit the quota is refused before it is written', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-q2-'));
  const app = createApp({ dbFile: ':memory:', dataDir, features: ['uploads'], config: { uploads: { quotaBytes: 150 } } });
  await new Promise((r) => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const reg = await (await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'ann', password: 'password-ann' }) })).json();
    const g = await (await fetch(base + '/api/guilds', { method: 'POST', headers: { authorization: 'Bearer ' + reg.token, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'G' }) })).json();
    const [ch] = await (await fetch(base + `/api/guilds/${g.id}/channels`, { headers: { authorization: 'Bearer ' + reg.token } })).json();
    const fd = new FormData(); fd.append('file', new Blob([Buffer.alloc(20 * 1048576, 1)]), 'big.bin'); // big enough that an undrained 413 would reach fetch as a reset
    const res = await fetch(base + `/api/channels/${ch.id}/attachments`, { method: 'POST', headers: { authorization: 'Bearer ' + reg.token }, body: fd });
    assert.equal(res.status, 413); assert.equal((await res.json()).error, 'quota_exceeded');
    const up = path.join(dataDir, 'uploads');
    assert.deepEqual(fs.existsSync(up) ? fs.readdirSync(up) : [], [], 'nothing was written');
  } finally {
    app.close(); fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('S8: over the quota → 413 quota_exceeded; unattached uploads expire after an hour', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-q-'));
  const app = createApp({ dbFile: ':memory:', dataDir, features: ['uploads'], config: { uploads: { quotaBytes: 150 } } });
  await new Promise((r) => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (method, p, token, body) => {
    const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) }, body: body instanceof FormData ? body : body && JSON.stringify(body) });
    const t = await res.text(); return { status: res.status, body: t ? JSON.parse(t) : null };
  };
  try {
    const { body: reg } = await j('POST', '/api/auth/register', null, { username: 'ann', password: 'password-ann' });
    const g = (await j('POST', '/api/guilds', reg.token, { name: 'G' })).body;
    const ch = (await j('GET', `/api/guilds/${g.id}/channels`, reg.token)).body[0];
    const up = () => { const fd = new FormData(); fd.append('file', new Blob([PNG]), 'x.png'); return j('POST', `/api/channels/${ch.id}/attachments`, reg.token, fd); };
    assert.equal((await up()).status, 201);
    assert.equal((await up()).status, 201);
    const r = await up();
    assert.equal(r.status, 413); assert.equal(r.body.error, 'quota_exceeded');
    const parts = () => fs.readdirSync(path.join(dataDir, 'uploads')).filter((n) => n.endsWith('.part')).length;
    for (let i = 0; i < 40 && parts(); i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(parts(), 0);
    // expiry: a pending row two hours old is swept, one 30 minutes old is kept
    const ago = (ms) => new Date(Date.now() - ms).toISOString();
    app.store.db.prepare('UPDATE attachments SET created_at = ? WHERE rowid = (SELECT MIN(rowid) FROM attachments)').run(ago(2 * 3600e3));
    sweep(app.store.db, path.join(dataDir, 'uploads'));
    assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n, 1);
  } finally { app.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});
