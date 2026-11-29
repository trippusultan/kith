import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const settle = () => new Promise((r) => setTimeout(r, 100)); // file removal is asynchronous
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-stk-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['stickers'] });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, { token, body } = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const reg = async (name) => { const r = await call('POST', '/api/auth/register', { body: { username: name, password: 'password-' + name } }); return { token: r.body.token, id: r.body.user.id }; };
  const up = async (token, gid, name, data = PNG) => {
    const fd = new FormData(); fd.append('name', name); fd.append('file', new Blob([data]), 'x.png');
    const res = await fetch(`${base}/api/guilds/${gid}/stickers`, { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: fd });
    return { status: res.status, body: await res.json() };
  };
  const close = () => { app.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { app, dir, call, reg, up, close };
}

test('stickers: upload, send, decorate, delete, with no roles feature (owner only)', async () => {
  const k = await boot();
  try {
    const owner = await k.reg('olive'); const other = await k.reg('otto');
    const g = (await k.call('POST', '/api/guilds', { token: owner.token, body: { name: 'G' } })).body;
    const ch = (await k.call('GET', `/api/guilds/${g.id}/channels`, { token: owner.token })).body[0];
    const s = await k.up(owner.token, g.id, 'smile');
    assert.equal(s.status, 201);
    assert.equal((await k.up(other.token, g.id, 'nope')).status, 404);
    // a non-member cannot use it, a message needs a real id
    const mk = (token, ids) => k.call('POST', `/api/channels/${ch.id}/messages`, { token, body: { content: '', sticker_ids: ids } });
    assert.equal((await mk(owner.token, [s.body.id])).body.stickers[0].url, s.body.url);
    assert.equal((await mk(owner.token, [s.body.id, s.body.id])).status, 201, 'repeating a sticker is allowed');
    assert.equal((await mk(owner.token, [{}])).body.error, 'invalid_stickers');
    assert.equal((await mk(owner.token, null)).body.error, 'invalid_content', 'null means none');
    // deleting removes file, row and links
    assert.equal((await k.call('DELETE', `/api/guilds/${g.id}/stickers/${s.body.id}`, { token: owner.token })).status, 204);
    await settle();
    assert.deepEqual(fs.readdirSync(path.join(k.dir, 'stickers')), []);
    const msgs = (await k.call('GET', `/api/channels/${ch.id}/messages`, { token: owner.token })).body;
    assert.ok(msgs.every((m) => m.stickers.length === 0));
  } finally { k.close(); }
});

test('stickers: bad names and a body without a file leave nothing on disk', async () => {
  const k = await boot();
  try {
    const owner = await k.reg('olive');
    const g = (await k.call('POST', '/api/guilds', { token: owner.token, body: { name: 'G' } })).body;
    assert.equal((await k.up(owner.token, g.id, 'x')).body.error, 'invalid_name');
    assert.equal((await k.up(owner.token, g.id, 'fine', Buffer.alloc(0))).body.error, 'invalid_image');
    await settle();
    assert.deepEqual(fs.readdirSync(path.join(k.dir, 'stickers')), []);
  } finally { k.close(); }
});
