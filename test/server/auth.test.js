import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../../server/store.js';
import { createAuth } from '../../server/auth.js';
import { HttpError } from '../../server/rest.js';

const code = (p) => p.then(() => null, (e) => e);

test('register validates, hashes with salt, and logs in', async () => {
  const store = openStore(':memory:');
  try {
    const auth = createAuth(store);
    const r = await auth.register('Zed', 'passw0rd!');
    assert.deepEqual({ ...r.user }, { id: r.user.id, username: 'Zed' });
    assert.equal(auth.userFromToken(r.token).id, r.user.id);
    const [salt, hash] = store.getUserByUsername('zed').password_hash.split(':');
    assert.ok(salt.length === 32 && hash.length === 128 && !hash.includes('passw0rd'));
    await auth.register('Zed2', 'passw0rd!');
    assert.notEqual(store.getUserByUsername('zed2').password_hash, store.getUserByUsername('zed').password_hash, 'per-user salt');
    for (const [u, p, c] of [['a', 'longenough', 'invalid_username'], ['bad name', 'longenough', 'invalid_username'], [5, 'longenough', 'invalid_username'], ['okname', 'short', 'invalid_password'], ['okname', 'x'.repeat(129), 'invalid_password'], ['okname', null, 'invalid_password']]) {
      const e = await code(auth.register(u, p));
      assert.ok(e instanceof HttpError && e.status === 400 && e.error === c, `${u}/${p}`);
    }
    const dup = await code(auth.register('ZED', 'passw0rd!'));
    assert.equal(dup.status, 409); assert.equal(dup.error, 'username_taken');
    const l = await auth.login('zed', 'passw0rd!');
    assert.equal(l.user.id, r.user.id); assert.notEqual(l.token, r.token);
    for (const [u, p] of [['zed', 'wrongpass1'], ['ghost', 'passw0rd!'], [{}, 'x'], ['zed', undefined]]) {
      const e = await code(auth.login(u, p));
      assert.ok(e && e.status === 401 && e.error === 'invalid_credentials');
    }
  } finally { store.close(); }
});

test('userFromToken never throws', () => {
  const store = openStore(':memory:');
  try {
    const auth = createAuth(store);
    for (const t of [undefined, null, 5, {}, '', 'x'.repeat(10000)]) assert.equal(auth.userFromToken(t), null);
    store.close();
    assert.equal(auth.userFromToken('abc'), null, 'closed store');
  } finally { try { store.close(); } catch { /* already closed */ } }
});
