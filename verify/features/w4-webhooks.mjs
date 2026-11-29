// Acceptance check for FEATURES.md 3.16.8 (webhooks).
import { createHash } from 'node:crypto';
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sameIds, sleep, ISO } from './_kit.mjs';

const dir = tmpDir('w4-webhooks');
let app; let w;
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
try {
  // Stand-ins for the announcements and forums features, so channel types exist without those features.
  const stubs = { name: 'type-stubs', setup(api) { api.hooks.channelTypes.announcement ??= { text: true }; api.hooks.channelTypes.forum ??= { text: false }; } };
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'webhooks', stubs] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Hooks', bob, carol);
  const g2 = await w.guild(alice, 'Elsewhere');
  const gen = g.general;
  const news = await w.channel(alice, g.id, 'news', 'announcement');
  const forum = await w.channel(alice, g.id, 'ideas', 'forum');
  const voice = await w.channel(alice, g.id, 'talk', 'voice');
  const lab = await w.channel(alice, g.id, 'lab');
  const lab2 = await w.channel(alice, g.id, 'lab-two');
  const foreign = g2.general;
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const A = await w.stream(alice); const B = await w.stream(bob); const C = await w.stream(carol); const E = await w.stream(eve);

  const role = (await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name: 'Hookers', permissions: ['manage_webhooks'] } }));
  assert.equal(role.status, 201, 'manage_webhooks is a known permission: ' + JSON.stringify(role.body));
  assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${bob.id}/roles/${role.body.id}`, { token: alice.token })).status, 204);

  const mk = (u, cid, body) => call('POST', `/api/channels/${cid}/webhooks`, { token: u && u.token, body });
  const fast = (hook, body) => call('POST', `/api/webhooks/${hook.id}/${hook.token}`, { body });
  // paced to stay under 5 per 2 s on one webhook, whatever the limiter counts
  const exec = async (hook, body, token = hook.token, id = hook.id) => { if (token === hook.token && id === hook.id) await sleep(450); return call('POST', `/api/webhooks/${id}/${token}`, { body }); };
  const msgs = async (u, cid) => (await call('GET', `/api/channels/${cid}/messages?limit=100`, { token: u.token })).body;

  // ---- create: permissions and validation ----
  assert.equal((await mk(carol, gen.id, { name: 'nope' })).status, 403, 'plain members cannot create');
  assert.equal((await mk(eve, gen.id, { name: 'nope' })).status, 404, 'outsiders get 404');
  assert.equal((await mk(null, gen.id, { name: 'nope' })).status, 401, 'needs auth');
  for (const bad of [{}, { name: '' }, { name: '   ' }, { name: 'n'.repeat(81) }, { name: 7 }]) {
    const r = await mk(alice, gen.id, bad);
    assert.equal(r.status, 400, 'invalid name ' + JSON.stringify(bad).slice(0, 30)); assert.equal(typeof r.body.error, 'string');
  }
  let r = await mk(alice, voice.id, { name: 'voice hook' }); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_channel', 'voice channels cannot have webhooks');
  r = await mk(alice, forum.id, { name: 'forum hook' }); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_channel', 'neither can channels without text');
  assert.equal((await mk(alice, 'nonexistent', { name: 'x' })).status, 404, 'unknown channel');
  assert.equal(count('SELECT COUNT(*) AS n FROM webhooks WHERE guild_id = ?', g.id), 0, 'rejected creates leave no rows');

  // ---- create: shape ----
  w.bus.clear();
  r = await mk(bob, gen.id, { name: '  Deploys  ' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body).sort(), ['channel_id', 'created_at', 'creator', 'guild_id', 'id', 'name', 'token', 'url']);
  const hook = r.body;
  assert.equal(hook.name, 'Deploys', 'trimmed'); assert.equal(hook.guild_id, g.id); assert.equal(hook.channel_id, gen.id);
  assert.equal(hook.creator.id, bob.id); assert.equal(hook.creator.username, 'bob'); assert.match(hook.created_at, ISO);
  assert.match(hook.token, /^[0-9a-f]{64}$/); assert.equal(hook.url, `/api/webhooks/${hook.id}/${hook.token}`);
  const row = app.store.db.prepare('SELECT * FROM webhooks WHERE id = ?').get(hook.id);
  assert.ok(row, 'row exists'); assert.equal(row.token_hash, sha256(hook.token), 'only the sha256 of the token is stored');
  assert.ok(!Object.values(row).some((v) => typeof v === 'string' && v.includes(hook.token)), 'the token itself is not stored');
  const news1 = (await mk(alice, news.id, { name: 'Newsflash' })); assert.equal(news1.status, 201, 'announcement channels are allowed'); assert.equal(news1.body.channel_id, news.id);

  // ---- list: no token again ----
  const chList = await call('GET', `/api/channels/${gen.id}/webhooks`, { token: alice.token });
  assert.equal(chList.status, 200); assert.equal(chList.body.length, 1);
  assert.deepEqual(Object.keys(chList.body[0]).sort(), ['channel_id', 'created_at', 'creator', 'guild_id', 'id', 'name']);
  assert.ok(!JSON.stringify(chList.body).includes(hook.token), 'the token is returned only at creation');
  const gList = await call('GET', `/api/guilds/${g.id}/webhooks`, { token: bob.token });
  assert.equal(gList.status, 200); assert.ok(sameIds(gList.body.map((x) => x.id), [hook.id, news1.body.id]), 'guild list spans channels');
  assert.equal((await call('GET', `/api/channels/${gen.id}/webhooks`, { token: carol.token })).status, 403);
  assert.equal((await call('GET', `/api/guilds/${g.id}/webhooks`, { token: carol.token })).status, 403);
  assert.equal((await call('GET', `/api/channels/${gen.id}/webhooks`, { token: eve.token })).status, 404);
  assert.equal((await call('GET', `/api/guilds/${g.id}/webhooks`, { token: eve.token })).status, 404);

  // ---- execute: public, shape, decoration ----
  w.bus.clear();
  r = await exec(hook, { content: 'build 42 passed' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.content, 'build 42 passed'); assert.equal(r.body.channel_id, gen.id); assert.equal(r.body.guild_id, g.id);
  assert.deepEqual(r.body.webhook, { id: hook.id, name: 'Deploys' });
  assert.equal(r.body.author.id, hook.id, 'author id is the webhook id'); assert.equal(r.body.author.username, 'Deploys', 'username defaults to the webhook name');
  assert.equal(r.body.author.bot, true); assert.equal(r.body.author.webhook, true);
  const m1 = r.body;
  const mc = w.seen((p) => p.t === 'MESSAGE_CREATE' && p.d.id === m1.id)[0];
  assert.ok(mc && mc.guild_id === g.id && mc.d.webhook.id === hook.id && mc.d.author.webhook === true, 'MESSAGE_CREATE is decorated for everyone');
  const live = await C.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === m1.id); assert.equal(live.d.author.username, 'Deploys');
  await E.none((f) => f.t === 'MESSAGE_CREATE', 300);
  const stored = app.store.db.prepare('SELECT author_id FROM messages WHERE id = ?').get(m1.id);
  assert.equal(String(stored.author_id), bob.id, 'posted as the webhook creator');
  const wm = app.store.db.prepare('SELECT * FROM webhook_messages WHERE message_id = ?').get(m1.id);
  assert.ok(wm && wm.webhook_id === hook.id, 'webhook_messages records the message');
  r = await exec(hook, { content: 'with name', username: 'Release Bot' });
  assert.equal(r.status, 200); assert.equal(r.body.author.username, 'Release Bot', 'username override'); assert.equal(r.body.webhook.name, 'Deploys', 'webhook keeps its own name');
  assert.equal(app.store.db.prepare('SELECT username FROM webhook_messages WHERE message_id = ?').get(r.body.id).username, 'Release Bot');
  const listed = (await msgs(alice, gen.id)).find((m) => m.id === m1.id);
  assert.ok(listed && listed.webhook && listed.webhook.id === hook.id && listed.author.webhook === true, 'history is decorated too');
  const plain = await w.msg(alice, gen.id, 'a human speaking');
  assert.equal(plain.webhook, null, 'webhook is null on ordinary messages'); assert.ok(!plain.author.webhook, 'and their author is not marked');
  assert.equal((await msgs(alice, gen.id)).find((m) => m.id === plain.id).webhook, null);

  // ---- execute: validation and secrets ----
  for (const bad of [{}, { content: '' }, { content: '   ' }, { content: 'x'.repeat(2001) }, { content: 5 }]) {
    r = await exec(hook, bad); assert.equal(r.status, 400, 'content ' + JSON.stringify(bad).slice(0, 30)); assert.equal(typeof r.body.error, 'string');
  }
  assert.equal((await exec(hook, { content: 'x'.repeat(2000) })).status, 200, '2000 chars is fine');
  assert.equal((await exec(hook, { content: 'hi', username: '' })).status, 400, 'empty username');
  assert.equal((await exec(hook, { content: 'hi', username: 'u'.repeat(81) })).status, 400, 'username over 80');
  assert.equal((await exec(hook, { content: 'hi', username: 'u'.repeat(80) })).status, 200, '80 is fine');
  r = await exec(hook, { content: 'x' }, 'f'.repeat(64)); assert.equal(r.status, 404); assert.equal(r.body.error, 'not_found', 'wrong token');
  assert.equal((await exec(hook, { content: 'x' }, hook.token.slice(1))).status, 404, 'short token');
  assert.equal((await exec(hook, { content: 'x' }, news1.body.token)).status, 404, 'another webhook token');
  assert.equal((await exec(hook, { content: 'x' }, hook.token, 'nonexistent')).status, 404, 'wrong id');
  assert.equal((await exec(hook, { content: 'x' }, hook.token, '999999999999')).status, 404, 'unknown numeric id');
  const t = await exec(news1.body, { content: 'headline' }); assert.equal(t.status, 200); assert.equal(t.body.channel_id, news.id, 'announcement webhooks post there');

  // ---- patch ----
  const pa = (u, id, body) => call('PATCH', `/api/webhooks/${id}`, { token: u && u.token, body });
  assert.equal((await pa(carol, hook.id, { name: 'x' })).status, 403, 'plain members cannot patch');
  assert.equal((await pa(eve, hook.id, { name: 'x' })).status, 404);
  assert.equal((await pa(alice, 'nonexistent', { name: 'x' })).status, 404);
  assert.equal((await pa(alice, hook.id, { name: '' })).status, 400); assert.equal((await pa(alice, hook.id, { name: 'n'.repeat(81) })).status, 400);
  assert.equal((await pa(alice, hook.id, { channel_id: voice.id })).body.error, 'invalid_channel', 'cannot move to a voice channel');
  assert.ok([400, 404].includes((await pa(alice, hook.id, { channel_id: foreign.id })).status), 'cannot move to another guild');
  assert.ok([400, 404].includes((await pa(alice, hook.id, { channel_id: 'nonexistent' })).status), 'unknown target channel');
  r = await pa(bob, hook.id, { name: 'Deploys 2' });
  assert.equal(r.status, 200); assert.equal(r.body.name, 'Deploys 2'); assert.equal(r.body.channel_id, gen.id, 'partial patch keeps the channel'); assert.ok(!('token' in r.body), 'no token on patch');
  r = await pa(alice, hook.id, { channel_id: lab.id });
  assert.equal(r.status, 200); assert.equal(r.body.channel_id, lab.id); assert.equal(r.body.name, 'Deploys 2'); assert.equal(r.body.creator.id, bob.id);
  assert.equal((await call('GET', `/api/channels/${gen.id}/webhooks`, { token: alice.token })).body.length, 0, 'it left the old channel');
  assert.equal((await call('GET', `/api/channels/${lab.id}/webhooks`, { token: alice.token })).body[0].id, hook.id, 'and is listed in the new one');
  r = await exec(hook, { content: 'after the move' });
  assert.equal(r.status, 200); assert.equal(r.body.channel_id, lab.id, 'the same url now posts in the new channel'); assert.equal(r.body.webhook.name, 'Deploys 2');

  // ---- rate limit: 5 per 2 s per webhook ----
  const burst = (await mk(alice, lab2.id, { name: 'Burst' })).body; const calm = (await mk(alice, lab2.id, { name: 'Calm' })).body;
  for (let i = 1; i <= 5; i++) assert.equal((await fast(burst, { content: 'b' + i })).status, 200, 'burst ' + i);
  r = await fast(burst, { content: 'b6' });
  assert.equal(r.status, 429); assert.equal(r.body.error, 'rate_limited'); assert.ok(r.body.retry_after > 0 && r.body.retry_after <= 2, 'retry_after');
  const raw = await fetch(w.base + burst.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'again' }) });
  assert.equal(raw.status, 429); assert.ok(Number(raw.headers.get('retry-after')) > 0, 'retry-after header');
  assert.equal((await exec(calm, { content: 'unaffected' })).status, 200, 'other webhooks have their own window');
  await sleep(2200);
  assert.equal((await exec(burst, { content: 'later' })).status, 200, 'the window slides');

  // ---- per-channel limit of 15 ----
  const full = await w.channel(alice, g.id, 'crowded');
  for (let i = 0; i < 15; i++) assert.equal((await mk(alice, full.id, { name: 'h' + i })).status, 201, 'hook ' + i);
  r = await mk(alice, full.id, { name: 'h15' }); assert.equal(r.status, 400); assert.equal(r.body.error, 'limit_reached', 'the 16th in a channel');
  assert.equal((await mk(alice, gen.id, { name: 'other channel is fine' })).status, 201, 'limit is per channel');

  // ---- delete ----
  assert.equal((await call('DELETE', `/api/webhooks/${burst.id}`, { token: carol.token })).status, 403);
  assert.equal((await call('DELETE', `/api/webhooks/${burst.id}`, { token: eve.token })).status, 404);
  assert.equal((await call('DELETE', `/api/webhooks/${burst.id}`, { token: bob.token })).status, 204, 'manage_webhooks may delete');
  assert.equal((await call('DELETE', `/api/webhooks/${burst.id}`, { token: bob.token })).status, 404, 'twice');
  r = await exec(burst, { content: 'ghost' }); assert.equal(r.status, 404); assert.equal(r.body.error, 'not_found', 'a deleted webhook cannot post');
  assert.equal((await call('GET', `/api/guilds/${g.id}/webhooks`, { token: alice.token })).body.some((x) => x.id === burst.id), false);

  // ---- cleanup with the channel and the guild ----
  assert.equal((await call('DELETE', `/api/channels/${full.id}`, { token: alice.token })).status, 204);
  assert.equal(count('SELECT COUNT(*) AS n FROM webhooks WHERE channel_id = ?', full.id), 0, 'deleting a channel removes its webhooks');
  assert.ok(count('SELECT COUNT(*) AS n FROM webhooks WHERE guild_id = ?', g.id) > 0);
  assert.equal(app.store.deleteGuild(g.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM webhooks WHERE guild_id = ?', g.id), 0, 'deleting the guild removes webhooks');
  assert.equal(count('SELECT COUNT(*) AS n FROM webhook_messages'), 0, 'and their message records');

  console.log('w4-webhooks check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
