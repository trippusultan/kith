// Forwarding a message with files: the copy is a hard link (no extra disk, no copy time) under its own name,
// and deleting the original message leaves the forwarded copy's file in place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

test('forwarded files are hard links that outlive the original message', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-fwd-'));
  const app = createApp({ dbFile: ':memory:', dataDir, features: ['uploads', 'forward'] });
  await new Promise((r) => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const j = async (method, p, token, body) => {
    const res = await fetch(base + p, { method, headers: { authorization: 'Bearer ' + token, ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) }, body: body instanceof FormData ? body : body && JSON.stringify(body) });
    const t = await res.text(); return { status: res.status, body: t ? JSON.parse(t) : null };
  };
  try {
    const reg = (await (await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'ann', password: 'password-ann' }) })).json());
    const t = reg.token;
    const g = (await j('POST', '/api/guilds', t, { name: 'G' })).body;
    const [a] = (await j('GET', `/api/guilds/${g.id}/channels`, t)).body;
    const b = (await j('POST', `/api/guilds/${g.id}/channels`, t, { name: 'two' })).body;
    const fd = new FormData(); fd.append('file', new Blob([PNG]), 'x.png');
    const [att] = (await j('POST', `/api/channels/${a.id}/attachments`, t, fd)).body;
    const orig = (await j('POST', `/api/channels/${a.id}/messages`, t, { attachment_ids: [att.id] })).body;
    const fwd = await j('POST', `/api/channels/${b.id}/messages`, t, { forward: { channel_id: a.id, message_id: orig.id } });
    assert.equal(fwd.status, 201, JSON.stringify(fwd.body));
    const [copy] = fwd.body.attachments;
    assert.ok(copy && copy.id !== att.id, 'the copy has its own id');
    const dir = path.join(dataDir, 'uploads');
    const [s1, s2] = [fs.statSync(path.join(dir, att.id)), fs.statSync(path.join(dir, copy.id))];
    assert.equal(s2.ino, s1.ino, 'same bytes on disk');
    assert.equal(s2.nlink, 2);
    assert.equal((await j('DELETE', `/api/channels/${a.id}/messages/${orig.id}`, t)).status, 204);
    for (let i = 0; i < 40 && fs.existsSync(path.join(dir, att.id)); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(!fs.existsSync(path.join(dir, att.id)), 'the original file went with its message');
    assert.deepEqual(fs.readFileSync(path.join(dir, copy.id)), PNG, 'the forwarded copy is intact');
  } finally {
    app.close(); fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
