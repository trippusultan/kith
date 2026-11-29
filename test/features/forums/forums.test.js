import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { sortPosts, applyPostEvent, replyLabel, ago, toggleTag } from '../../../client/features/forums.js';

const P = (id, o = {}) => ({ id, forum_id: 'f', pinned: false, tag_ids: [], created_at: '2026-01-01T00:00:00.000Z', last_message_at: '2026-01-01T00:00:00.000Z', ...o });

test('client helpers', () => {
  const a = P('1', { last_message_at: '2026-01-03T00:00:00.000Z' });
  const b = P('2', { created_at: '2026-01-02T00:00:00.000Z' });
  const c = P('3', { pinned: true });
  assert.deepEqual(sortPosts([a, b, c], 'activity').map((p) => p.id), ['3', '1', '2']);
  assert.deepEqual(sortPosts([a, b, c], 'created').map((p) => p.id), ['3', '2', '1']);
  let l = applyPostEvent([a], 'FORUM_POST_CREATE', { post: b }, 'f');
  assert.equal(l.length, 2);
  l = applyPostEvent(l, 'FORUM_POST_UPDATE', { post: { ...b, tag_ids: ['x'] } }, 'f', 'y');
  assert.deepEqual(l.map((p) => p.id), ['1'], 'an update that leaves the filter removes the card');
  assert.equal(applyPostEvent(l, 'FORUM_POST_CREATE', { post: { ...b, forum_id: 'other' } }, 'f').length, 1);
  assert.equal(applyPostEvent(l, 'FORUM_POST_DELETE', { id: '1', forum_id: 'f' }, 'f').length, 0);
  assert.deepEqual(['No replies', '1 reply', '4 replies'], [0, 1, 4].map(replyLabel));
  assert.equal(ago('2026-01-01T00:00:00.000Z', Date.parse('2026-01-01T00:00:30.000Z')), 'just now');
  assert.equal(ago('2026-01-01T00:00:00.000Z', Date.parse('2026-01-01T02:00:00.000Z')), '2 h ago');
  assert.deepEqual(toggleTag(['a'], 'a'), []);
  assert.deepEqual(toggleTag(['1', '2', '3', '4', '5'], '6'), ['1', '2', '3', '4', '5']);
});

test('forums server: settings, posts, bumps, cascade', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-forums-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'threads', 'forums'] });
  try {
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const call = async (method, p, token, body) => {
      const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const t = await res.text();
      return { status: res.status, body: t ? JSON.parse(t) : null };
    };
    const reg = async (n) => (await call('POST', '/api/auth/register', null, { username: n, password: 'password-' + n })).body;
    const ann = await reg('ann');
    const eve = await reg('eve');
    const g = (await call('POST', '/api/guilds', ann.token, { name: 'G' })).body;
    const general = (await call('GET', `/api/guilds/${g.id}/channels`, ann.token)).body[0];
    const f = (await call('POST', `/api/guilds/${g.id}/channels`, ann.token, { name: 'help', type: 'forum' })).body;
    const put = (body) => call('PUT', `/api/channels/${f.id}/forum`, ann.token, body);
    let r = await put({ guidelines: '', default_sort: 'activity', require_tag: true, tags: [{ name: 'bug', emoji: '🐛' }, { name: 'flag', emoji: '🇩🇪' }, { name: 'k', emoji: '1️⃣' }] });
    assert.equal(r.status, 200);
    assert.equal((await put({ guidelines: '', default_sort: 'activity', require_tag: false, tags: [{ name: 'a', emoji: '🐛x' }] })).body.error, 'invalid_settings');
    const bug = r.body.tags[0];
    r = await call('POST', `/api/channels/${f.id}/posts`, ann.token, { name: 'Hi', content: 'body' });
    assert.equal(r.body.error, 'tag_required');
    r = await call('POST', `/api/channels/${f.id}/posts`, ann.token, { name: 'Hi', content: 'body', tag_ids: [bug.id] });
    assert.equal(r.status, 201);
    assert.equal(r.body.message_count, 0);
    const post = r.body;
    assert.equal((await call('POST', `/api/channels/${post.id}/messages`, ann.token, { content: 'reply' })).status, 201);
    assert.equal((await call('GET', `/api/channels/${f.id}/posts`, ann.token)).body.posts[0].message_count, 1);
    assert.equal((await call('GET', `/api/channels/${general.id}/forum`, ann.token)).body.error, 'not_forum');
    assert.equal((await call('GET', `/api/channels/${f.id}/posts`, eve.token)).status, 404);
    assert.equal((await call('POST', `/api/channels/${f.id}/messages`, ann.token, { content: 'x' })).body.error, 'not_text_channel');
    // deleting the opening message leaves the count and blanks the preview
    const first = (await call('GET', `/api/channels/${post.id}/messages`, ann.token)).body.find((m) => m.content === 'body');
    assert.equal((await call('DELETE', `/api/channels/${post.id}/messages/${first.id}`, ann.token)).status, 204);
    const after = (await call('GET', `/api/channels/${f.id}/posts`, ann.token)).body.posts[0];
    assert.equal(after.message_count, 1);
    assert.equal(after.first_message, null);
    // deleting the forum removes its posts' threads
    assert.equal((await call('DELETE', `/api/channels/${f.id}`, ann.token)).status, 204);
    assert.equal(app.store.getChannel(post.id), null);
  } finally { app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
