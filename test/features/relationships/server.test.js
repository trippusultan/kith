import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';

test('relationships lifecycle over http', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-rel-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['relationships'] });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, url, token, body) => {
    const res = await fetch(base + url, { method, headers: { ...(token && { authorization: 'Bearer ' + token }), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const t = await res.text();
    return { status: res.status, body: t ? JSON.parse(t) : null };
  };
  try {
    const reg = async (n) => { const r = await call('POST', '/api/auth/register', null, { username: n, password: 'password-' + n }); return { token: r.body.token, id: r.body.user.id }; };
    const a = await reg('ann'); const b = await reg('ben');
    const R = '/api/users/@me/relationships';
    const ty = async (u) => (await call('GET', R, u.token)).body.map((x) => x.type);
    assert.equal((await call('POST', R, a.token, { username: 'ann' })).body.error, 'invalid_target');
    assert.equal((await call('POST', R, a.token, { username: 'zed' })).status, 404);
    assert.equal((await call('POST', R, a.token, { username: 'ben' })).status, 200);
    assert.deepEqual([await ty(a), await ty(b)], [['outgoing'], ['incoming']]);
    assert.equal((await call('PUT', `${R}/${b.id}`, a.token, { type: 'friend' })).body.error, 'invalid_state');
    assert.equal((await call('PUT', `${R}/${a.id}`, b.token, { type: 'friend' })).status, 200);
    assert.equal((await call('POST', R, b.token, { username: 'ann' })).status, 409);
    assert.equal((await call('PUT', `${R}/${a.id}`, b.token, { type: 'blocked' })).status, 200);
    assert.deepEqual([await ty(a), await ty(b)], [[], ['blocked']]);
    assert.equal((await call('POST', R, a.token, { username: 'ben' })).status, 403);
    assert.equal((await call('DELETE', `${R}/${a.id}`, b.token)).status, 204);
    assert.deepEqual(await ty(b), []);
  } finally { app.server.close(); app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
