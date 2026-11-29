import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { groupCandidates, groupTitle, groupErrorText, dmErrorText } from '../../../client/features/dms.js';

test('pure client helpers', () => {
  const guilds = [{ members: [{ user: { id: '1', username: 'zed' } }, { user: { id: '2', username: 'amy' } }, { user: { id: '3', username: 'me' } }] }];
  const dms = [{ recipients: [{ id: '2', username: 'amy' }, { id: '4', username: 'bob' }] }];
  assert.deepEqual(groupCandidates(guilds, dms, '3', ['1']).map((u) => u.username), ['amy', 'bob']);
  assert.equal(groupTitle({ name: 'Crew' }, 'a, b'), 'Crew');
  assert.equal(groupTitle({ name: '' }, 'a, b'), 'a, b');
  assert.equal(groupErrorText({ error: 'too_many_recipients' }), 'A group has at most 10 people');
  assert.equal(groupErrorText({ status: 500 }), null);
  assert.equal(dmErrorText({ status: 403, error: 'blocked' }), "You can't message this person");
});

async function harness(features) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-grp-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, url, token, body) => {
    const res = await fetch(base + url, { method, headers: { ...(token && { authorization: 'Bearer ' + token }), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const t = await res.text();
    return { status: res.status, body: t ? JSON.parse(t) : null };
  };
  const reg = async (n) => { const r = await call('POST', '/api/auth/register', null, { username: n, password: 'password-' + n }); return { token: r.body.token, id: r.body.user.id }; };
  const done = () => { app.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { app, call, reg, done };
}

async function crowd(h, names) {
  const users = [];
  for (const n of names) users.push(await h.reg(n));
  const g = await h.call('POST', '/api/guilds', users[0].token, { name: 'G' });
  const inv = await h.call('POST', `/api/guilds/${g.body.id}/invites`, users[0].token);
  for (const u of users.slice(1)) await h.call('POST', `/api/invites/${inv.body.code}`, u.token);
  return users;
}

test('group lifecycle, ownership hand-over and limits', async () => {
  const h = await harness(['dms']);
  const { call } = h;
  try {
    const [a, b, c, d] = await crowd(h, ['ann', 'ben', 'cy', 'di']);
    assert.equal((await call('POST', '/api/dms', a.token, { user_ids: [b.id] })).body.error, 'invalid_recipient');
    assert.equal((await call('POST', '/api/dms', a.token, { user_ids: [b.id, a.id] })).status, 400, 'self does not count');
    assert.equal((await call('POST', '/api/dms', a.token, { user_ids: [b.id, '999999'] })).status, 404);
    const made = await call('POST', '/api/dms', a.token, { user_ids: [b.id, c.id], name: '  Crew ' });
    assert.equal(made.status, 201);
    assert.equal(made.body.name, 'Crew');
    const pair = await call('POST', '/api/dms', b.token, { user_id: c.id });
    assert.equal(pair.status, 201, 'a one-to-one DM is separate from a group');
    assert.equal(pair.body.owner_id, null);
    assert.equal((await call('PATCH', `/api/dms/${made.body.id}`, c.token, { name: '' })).body.name, '');
    assert.equal((await call('PATCH', `/api/dms/${made.body.id}`, c.token, {})).status, 400);
    assert.equal((await call('PATCH', `/api/dms/${pair.body.id}`, b.token, { name: 'x' })).status, 404, 'one-to-one DMs are not renamable');
    assert.equal((await call('PUT', `/api/dms/${made.body.id}/recipients/${b.id}`, a.token)).status, 204, 'adding a participant again is a no-op');
    assert.equal((await call('PUT', `/api/dms/${made.body.id}/recipients/${d.id}`, d.token)).status, 404);
    assert.equal((await call('DELETE', `/api/dms/${made.body.id}/recipients/${c.id}`, d.token)).status, 404);
    // the owner leaves: ben (lowest id left) takes over
    assert.equal((await call('DELETE', `/api/dms/${made.body.id}/recipients/${a.id}`, a.token)).status, 204);
    const mine = (await call('GET', '/api/dms', b.token)).body.find((x) => x.id === made.body.id);
    assert.equal(mine.owner_id, b.id);
    assert.equal(mine.recipients.length, 2);
    assert.equal((await call('PUT', `/api/dms/${made.body.id}/recipients/${a.id}`, b.token)).status, 204, 'the new owner can add');
    for (const u of [a, c]) await call('DELETE', `/api/dms/${made.body.id}/recipients/${u.id}`, u.token);
    assert.equal((await call('DELETE', `/api/dms/${made.body.id}/recipients/${b.id}`, b.token)).status, 204);
    assert.equal((await call('GET', `/api/channels/${made.body.id}/messages`, b.token)).status, 404, 'an empty group is deleted');
  } finally { h.done(); }
});

test('blocking applies to one-to-one DMs when relationships exists, and degrades when not', async () => {
  const withRel = await harness(['dms', 'relationships']);
  try {
    const { call } = withRel;
    const [a, b, c] = await crowd(withRel, ['ann', 'ben', 'cy']);
    const dm = await call('POST', '/api/dms', a.token, { user_id: b.id });
    const grp = await call('POST', '/api/dms', a.token, { user_ids: [b.id, c.id] });
    await call('PUT', `/api/users/@me/relationships/${b.id}`, a.token, { type: 'blocked' });
    const sent = (tok, id) => call('POST', `/api/channels/${id}/messages`, tok, { content: 'hi' });
    assert.equal((await sent(b.token, dm.body.id)).body.error, 'blocked');
    assert.equal((await call('POST', '/api/dms', b.token, { user_id: a.id })).body.error, 'blocked');
    assert.equal((await sent(b.token, grp.body.id)).status, 201);
  } finally { withRel.done(); }
  const plain = await harness(['dms']);
  try {
    const [a, b] = await crowd(plain, ['ann', 'ben']);
    const dm = await plain.call('POST', '/api/dms', a.token, { user_id: b.id });
    assert.equal((await plain.call('POST', `/api/channels/${dm.body.id}/messages`, b.token, { content: 'hi' })).status, 201);
  } finally { plain.done(); }
});
