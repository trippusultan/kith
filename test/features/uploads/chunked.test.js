// Chunked uploads: a file bigger than one request may carry goes up in CHUNK pieces and becomes an ordinary attachment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../../../server/index.js';
import { CHUNK, MAX_FILE } from '../../../server/features/uploads.js';
import { planUploads, CHUNK_BYTES, MAX_BYTES } from '../../../client/features/uploads.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function boot(config = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-chunk-'));
  const app = createApp({ dbFile: ':memory:', dataDir, features: ['uploads'], config });
  await new Promise((r) => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (method, p, token, body, headers = {}) => {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(base + p, {
      method,
      headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
      body: raw ? body : body && JSON.stringify(body),
    });
    const t = await res.text();
    return { status: res.status, body: t ? JSON.parse(t) : null };
  };
  const user = async (name) => (await j('POST', '/api/auth/register', null, { username: name, password: 'password-' + name })).body.token;
  const channel = async (tok) => {
    const g = (await j('POST', '/api/guilds', tok, { name: 'G' })).body;
    return (await j('GET', `/api/guilds/${g.id}/channels`, tok)).body[0];
  };
  const done = () => { app.close(); fs.rmSync(dataDir, { recursive: true, force: true }); };
  return { base, dataDir, j, user, channel, done };
}

test('client and server agree on the sizes', () => {
  assert.equal(CHUNK_BYTES, CHUNK);
  assert.equal(MAX_BYTES, MAX_FILE);
  assert.ok(CHUNK + 65536 < 32 * 1048576, 'a piece and its headers fit in one 32 MiB request');
});

test('planUploads: small files share requests up to one chunk, big ones go alone in pieces', () => {
  const it = (name, mb) => ({ name, file: { size: mb * 1048576 } });
  const names = (steps) => steps.map((s) => (s.big ? 'big:' + s.big.name : s.items.map((x) => x.name).join('+')));
  assert.deepEqual(names(planUploads([it('a', 1), it('b', 10), it('big', 40), it('c', 10), it('d', 2)])), ['a+b', 'big:big', 'c+d']);
  assert.deepEqual(names(planUploads([it('x', 16), it('y', 1)])), ['x', 'y'], 'a full chunk is not topped up');
});

test('a 20 MB file in two pieces becomes an attachment that can be sent', async () => {
  const t = await boot();
  try {
    const tok = await t.user('ann');
    const ch = await t.channel(tok);
    const file = Buffer.concat([PNG, Buffer.alloc(20 * 1048576 - PNG.length, 3)]);
    const b = await t.j('POST', `/api/channels/${ch.id}/attachments/chunked`, tok, { filename: 'big/../pic.png', size: file.length });
    assert.equal(b.status, 201); assert.equal(b.body.chunk_bytes, CHUNK);
    const id = b.body.upload_id;
    const p1 = await t.j('PUT', `/api/attachments/chunked/${id}?offset=0`, tok, file.subarray(0, CHUNK));
    assert.deepEqual(p1, { status: 200, body: { received: CHUNK } });
    const p2 = await t.j('PUT', `/api/attachments/chunked/${id}?offset=${CHUNK}`, tok, file.subarray(CHUNK));
    assert.equal(p2.status, 201, JSON.stringify(p2.body));
    assert.equal(p2.body.content_type, 'image/png', 'sniffed from the first piece');
    assert.equal(p2.body.size, file.length);
    assert.ok(!/[\/\\]/.test(p2.body.filename), 'the name is sanitised');
    assert.ok(fs.readFileSync(path.join(t.dataDir, 'uploads', id)).equals(file), 'the pieces were joined in order');
    const m = await t.j('POST', `/api/channels/${ch.id}/messages`, tok, { attachment_ids: [id] });
    assert.equal(m.status, 201); assert.equal(m.body.attachments[0].id, id);
    assert.equal((await t.j('PUT', `/api/attachments/chunked/${id}?offset=0`, tok, Buffer.from('x'))).status, 404, 'a finished upload takes no more pieces');
  } finally { t.done(); }
});

test('refusals: too big, over quota, wrong order, oversized piece, someone else; each one readable, nothing written', async () => {
  const t = await boot({ uploads: { quotaBytes: 40 * 1048576 } });
  try {
    const ann = await t.user('ann'); const bo = await t.user('bo');
    const ch = await t.channel(ann);
    const begin = (size) => t.j('POST', `/api/channels/${ch.id}/attachments/chunked`, ann, { filename: 'f.bin', size });
    assert.equal((await begin(MAX_FILE + 1)).body.error, 'payload_too_large');
    assert.equal((await begin(0)).status, 400);
    const { upload_id: id } = (await begin(30 * 1048576)).body;
    assert.equal((await begin(20 * 1048576)).body.error, 'quota_exceeded', 'storage promised to unfinished uploads counts');
    assert.equal((await t.j('PUT', `/api/attachments/chunked/${id}?offset=5`, ann, Buffer.alloc(10))).body.error, 'chunk_out_of_order');
    const big = await t.j('PUT', `/api/attachments/chunked/${id}?offset=0`, ann, Buffer.alloc(CHUNK + 1));
    assert.equal(big.status, 413, 'a piece over CHUNK is refused, and the refusal arrives');
    assert.equal((await t.j('PUT', `/api/attachments/chunked/${id}?offset=0`, bo, Buffer.alloc(10))).status, 404, 'only the uploader can add to it');
    assert.deepEqual(await t.j('PUT', `/api/attachments/chunked/${id}?offset=0`, ann, Buffer.alloc(10)), { status: 200, body: { received: 10 } }, 'nothing was written by the refusals');
  } finally { t.done(); }
});

test('a second PUT while a piece is being written is refused without harming the upload, and says where it stands', async () => {
  const t = await boot();
  try {
    const tok = await t.user('ann');
    const ch = await t.channel(tok);
    const size = 2 * 1048576;
    const { upload_id: id } = (await t.j('POST', `/api/channels/${ch.id}/attachments/chunked`, tok, { filename: 'f.bin', size })).body;
    const half = size / 2;
    // the first piece: the whole upload in one PUT, half of it sent, the rest held back
    let release;
    const first = new Promise((resolve, reject) => {
      const req = http.request(`${t.base}/api/attachments/chunked/${id}?offset=0`, { method: 'PUT', headers: { authorization: 'Bearer ' + tok, 'content-length': half * 2 } }, (res) => {
        let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(s) }));
      });
      req.on('error', reject);
      req.write(Buffer.alloc(half, 1));
      release = () => req.end(Buffer.alloc(half, 2));
    });
    const part = path.join(t.dataDir, 'uploads', id + '.part');
    for (let i = 0; i < 40 && fs.statSync(part).size === 0; i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(fs.statSync(part).size > 0, 'the first piece is being written');
    const retry = await t.j('PUT', `/api/attachments/chunked/${id}?offset=0`, tok, Buffer.alloc(size, 1));
    assert.equal(retry.status, 409); assert.equal(retry.body.received, 0);
    release();
    const done = await first;
    assert.equal(done.status, 201, JSON.stringify(done.body)); assert.equal(done.body.size, size);
  } finally { t.done(); }
});

test('a piece sent again after its reply was lost gets a 409 that says how far the upload got', async () => {
  const t = await boot();
  try {
    const tok = await t.user('ann');
    const ch = await t.channel(tok);
    const { upload_id: id } = (await t.j('POST', `/api/channels/${ch.id}/attachments/chunked`, tok, { filename: 'f.bin', size: CHUNK + 10 })).body;
    assert.equal((await t.j('PUT', `/api/attachments/chunked/${id}?offset=0`, tok, Buffer.alloc(CHUNK))).status, 200);
    const again = await t.j('PUT', `/api/attachments/chunked/${id}?offset=0`, tok, Buffer.alloc(CHUNK));
    assert.deepEqual([again.status, again.body.error, again.body.received], [409, 'chunk_out_of_order', CHUNK]);
    assert.equal((await t.j('PUT', `/api/attachments/chunked/${id}?offset=${CHUNK}`, tok, Buffer.alloc(10))).status, 201);
  } finally { t.done(); }
});

test('a piece cut off mid-way is dropped, and the same piece can be sent again', async () => {
  const t = await boot();
  try {
    const tok = await t.user('ann');
    const ch = await t.channel(tok);
    const size = 3 * 1048576;
    const { upload_id: id } = (await t.j('POST', `/api/channels/${ch.id}/attachments/chunked`, tok, { filename: 'f.bin', size })).body;
    // declare the whole piece, send half, hang up
    await new Promise((resolve) => {
      const req = http.request(`${t.base}/api/attachments/chunked/${id}?offset=0`, { method: 'PUT', headers: { authorization: 'Bearer ' + tok, 'content-length': size } });
      req.on('error', () => resolve());
      req.write(Buffer.alloc(size / 2, 1), () => setTimeout(() => { req.destroy(); resolve(); }, 150));
    });
    const part = path.join(t.dataDir, 'uploads', id + '.part');
    for (let i = 0; i < 40 && fs.statSync(part).size !== 0; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(fs.statSync(part).size, 0, 'the half piece was dropped');
    const r = await t.j('PUT', `/api/attachments/chunked/${id}?offset=0`, tok, Buffer.alloc(size, 2));
    assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.size, size);
  } finally { t.done(); }
});
