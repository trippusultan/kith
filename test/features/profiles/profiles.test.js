import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { mergeProfile } from '../../../server/features/profiles.js';
import { nameFor, safeAccent } from '../../../client/features/profiles.js';

const fail = (code) => Object.assign(new Error(code), { code });

test('mergeProfile is partial and validates', () => {
  const cur = { display_name: 'A', bio: 'b', accent_color: '#112233' };
  assert.deepEqual(mergeProfile(cur, {}, fail), cur);
  assert.equal(mergeProfile(cur, { display_name: '  Z ' }, fail).display_name, 'Z');
  assert.equal(mergeProfile(cur, { bio: null }, fail).bio, null);
  assert.equal(mergeProfile(cur, { accent_color: '#AABBCC' }, fail).accent_color, '#aabbcc');
  for (const bad of [{ display_name: '' }, { display_name: 5 }, { bio: 'x'.repeat(191) }, { accent_color: 'red' }]) assert.throws(() => mergeProfile(cur, bad, fail));
});

test('client helpers', () => {
  const cache = new Map([['1', { display_name: 'Ally' }]]);
  assert.equal(nameFor(cache, { id: '1', username: 'alice' }), 'Ally');
  assert.equal(nameFor(cache, { id: '2', username: 'bob' }), 'bob');
  assert.equal(safeAccent('#aabbcc'), '#aabbcc');
  assert.equal(safeAccent('url(x)'), null);
});

test('partial PATCH over HTTP keeps omitted keys', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['profiles'] });
  try {
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const j = (p, o = {}) => fetch(base + p, { ...o, headers: { 'content-type': 'application/json', ...(o.headers || {}) }, body: o.body && JSON.stringify(o.body) });
    const reg = await (await j('/api/auth/register', { method: 'POST', body: { username: 'zed', password: 'password-zed' } })).json();
    const auth = { authorization: 'Bearer ' + reg.token };
    await j('/api/users/@me/profile', { method: 'PATCH', headers: auth, body: { display_name: 'Z', bio: 'hi' } });
    const r = await (await j('/api/users/@me/profile', { method: 'PATCH', headers: auth, body: { bio: 'yo' } })).json();
    assert.equal(r.display_name, 'Z'); assert.equal(r.bio, 'yo');
  } finally {
    app.close(); fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C1: only message author names and avatars open a card', async () => {
  const { isCardSource } = await import('../../../client/features/profiles.js');
  const el = (className, parentClass, id = '1') => ({ className, dataset: { userId: id }, parentElement: { className: parentClass } });
  assert.equal(isCardSource(el('msg-author', 'msg-head')), true);
  assert.equal(isCardSource(el('avatar lg', 'group')), true);
  assert.equal(isCardSource(el('avatar dm-av', 'chan dm-item')), false);
  assert.equal(isCardSource(el('avatar', 'voice-user')), false);
  assert.equal(isCardSource(el('rt-mention', 'msg-text')), false);
});
