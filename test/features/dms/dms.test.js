import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { openOrder } from '../../../client/features/dms.js';

test('openOrder sorts by last activity, falling back to channel id', () => {
  const dms = [{ id: '10' }, { id: '30' }, { id: '20' }];
  assert.deepEqual(openOrder(dms, new Map([['10', '99']])).map((d) => d.id), ['10', '30', '20']);
  assert.deepEqual(openOrder(dms).map((d) => d.id), ['30', '20', '10']);
  assert.deepEqual(openOrder([{ id: '1', last_message_id: '50' }, { id: '40' }]).map((d) => d.id), ['1', '40']);
});

test('dm lifecycle over http', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-dms-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['dms'] });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, url, token, body) => {
    const res = await fetch(base + url, {
      method, headers: { ...(token && { authorization: 'Bearer ' + token }), 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    });
    const t = await res.text();
    return { status: res.status, body: t ? JSON.parse(t) : null };
  };
  try {
    const reg = async (n) => {
      const r = await call('POST', '/api/auth/register', null, { username: n, password: 'password-' + n });
      return { token: r.body.token, id: r.body.user.id };
    };
    const a = await reg('ann'); const b = await reg('ben'); const c = await reg('cy');
    const g = await call('POST', '/api/guilds', a.token, { name: 'G' });
    const inv = await call('POST', `/api/guilds/${g.body.id}/invites`, a.token);
    await call('POST', `/api/invites/${inv.body.code}`, b.token);
    assert.equal((await call('POST', '/api/dms', a.token, { user_id: a.id })).body.error, 'invalid_recipient');
    assert.equal((await call('POST', '/api/dms', a.token, { user_id: { x: 1 } })).body.error, 'invalid_recipient');
    assert.equal((await call('POST', '/api/dms', a.token, {})).body.error, 'invalid_recipient');
    assert.equal((await call('POST', '/api/dms', a.token, { user_id: c.id })).status, 403);
    const made = await call('POST', '/api/dms', a.token, { username: 'BEN' });
    assert.equal(made.status, 201);
    assert.equal((await call('POST', '/api/dms', b.token, { user_id: a.id })).status, 200);
    assert.equal((await call('GET', `/api/channels/${made.body.id}/messages`, c.token)).status, 404);
    assert.equal((await call('GET', '/api/dms', c.token)).body.length, 0);
    assert.equal((await call('GET', '/api/dms', b.token)).body[0].recipients.length, 2);
  } finally {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C4: new-DM errors map to DM-specific text', async () => {
  const { dmErrorText } = await import('../../../client/features/dms.js');
  assert.equal(dmErrorText({ status: 404, error: 'not_found' }), 'No user with that name');
  assert.equal(dmErrorText({ status: 403, error: 'forbidden' }), 'You can only message people you share a space with');
  assert.equal(dmErrorText({ status: 400, error: 'invalid_recipient' }), "You can't message yourself");
  assert.equal(dmErrorText({ status: 500 }), null);
});
