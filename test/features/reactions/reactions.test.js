import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { validEmoji } from '../../../server/features/reactions.js';
import { PICKER_EMOJI, reactionPath, reactedBy, chipTitle } from '../../../client/features/reactions.js';
import { preview, withReply } from '../../../client/features/replies.js';
import { canPin } from '../../../client/features/pins.js';

test('validEmoji accepts one emoji only', () => {
  for (const ok of ['👍', '❤️', '🇮🇳', '👨‍👩‍👧‍👦', '👍🏽']) assert.equal(validEmoji(ok), true, ok);
  for (const bad of ['', 'a', '1', '👍👍', ':smile:', '🇮', '🇮🇳🇺', '👨‍👩‍👧‍👦‍👦‍👦‍👦', 5, null]) assert.equal(validEmoji(bad), false, String(bad));
});

test('every picker emoji is valid and the picker is about forty', () => {
  assert.equal(PICKER_EMOJI.length, 40);
  assert.equal(new Set(PICKER_EMOJI).size, 40);
  for (const e of PICKER_EMOJI) assert.equal(validEmoji(e), true, e);
});

test('client helpers', () => {
  assert.equal(reactionPath('1', '2', '👍'), '/api/channels/1/messages/2/reactions/%F0%9F%91%8D');
  assert.equal(reactedBy({ user_ids: ['a', 'b'] }, 'b'), true);
  assert.equal(reactedBy({ user_ids: ['a'] }, 'z'), false);
  assert.equal(chipTitle({ emoji: '🎉', user_ids: ['a', 'b'] }, (id) => id.toUpperCase()), 'A, B reacted with 🎉');
  const many = { emoji: '🎉', user_ids: Array.from({ length: 12 }, (_, i) => 'u' + i) };
  assert.match(chipTitle(many, (id) => id), /and 2 more reacted with/);
  assert.equal(preview('a  b\n c'), 'a b c');
  assert.equal(preview('x'.repeat(200), 10).length, 10);
  assert.deepEqual(withReply({ a: 1 }, { id: '9', channelId: 'c' }, 'c'), { a: 1, reply_to_id: '9' });
  assert.deepEqual(withReply({ a: 1 }, { id: '9', channelId: 'c' }, 'other'), { a: 1 });
  assert.deepEqual(withReply({}, null, 'c'), {});
  assert.equal(canPin(() => true, { guild: { id: 'g' } }), true);
  assert.equal(canPin(() => false, { guild: { id: 'g' } }), false);
  assert.equal(canPin(() => false, { channel: { type: 'dm' } }), true);
  assert.equal(canPin(() => true, { channel: { type: 'text' } }), false);
});

test('reactions, replies and pins over HTTP', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-rx-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['reactions', 'replies', 'pins'] });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, url, token, body) => {
    const res = await fetch(base + url, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  try {
    const reg = async (n) => (await call('POST', '/api/auth/register', null, { username: n, password: 'password-' + n })).body;
    const alice = await reg('alice'); const bob = await reg('bob');
    const guild = (await call('POST', '/api/guilds', alice.token, { name: 'G' })).body;
    const ch = (await call('GET', `/api/guilds/${guild.id}/channels`, alice.token)).body[0].id;
    const code = (await call('POST', `/api/guilds/${guild.id}/invites`, alice.token)).body.code;
    await call('POST', `/api/invites/${code}`, bob.token);
    const m = (await call('POST', `/api/channels/${ch}/messages`, alice.token, { content: 'hello' })).body;
    assert.deepEqual([m.reactions, m.reply_to, m.pinned], [[], null, false]);

    const put = (u, id, e, method = 'PUT') => call(method, reactionPath(ch, id, e), u.token);
    assert.equal((await put(bob, m.id, '🎉')).status, 204);
    assert.equal((await put(bob, m.id, 'x')).body.error, 'invalid_emoji');
    const listed = (await call('GET', `/api/channels/${ch}/messages`, alice.token)).body;
    assert.deepEqual(listed[0].reactions, [{ emoji: '🎉', count: 1, user_ids: [bob.user.id] }]);
    assert.equal((await put(bob, m.id, '🎉', 'DELETE')).status, 204);

    const r = await call('POST', `/api/channels/${ch}/messages`, bob.token, { content: 'yes', reply_to_id: m.id });
    assert.equal(r.body.reply_to.content, 'hello');
    assert.deepEqual(r.body.reply_to.author, { id: alice.user.id, username: 'alice' });
    assert.equal((await call('POST', `/api/channels/${ch}/messages`, bob.token, { content: 'x', reply_to_id: '1' })).body.error, 'invalid_reply');

    assert.equal((await call('PUT', `/api/channels/${ch}/pins/${m.id}`, bob.token)).status, 403);
    assert.equal((await call('PUT', `/api/channels/${ch}/pins/${m.id}`, alice.token)).status, 204);
    assert.deepEqual((await call('GET', `/api/channels/${ch}/pins`, bob.token)).body.map((x) => [x.id, x.pinned]), [[m.id, true]]);
  } finally {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C9: noArgs drops the Event a resize listener would pass', async () => {
  const { noArgs } = await import('../../../client/features/reactions.js');
  let got;
  noArgs((...a) => { got = a; })(new Event('resize'));
  assert.deepEqual(got, []);
});
