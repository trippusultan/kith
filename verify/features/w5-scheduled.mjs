// Acceptance check for FEATURES.md 3.19: scheduled messages.
import path from 'node:path';
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sleep } from './_kit.mjs';

const dir = tmpDir('scheduled');
const dbFile = path.join(dir, 'kith.db');
const FEATURES = ['dms', 'relationships', 'moderation', 'overwrites', 'scheduled'];
const CONFIG = { scheduled: { minLeadSeconds: 0, sweepMs: 100 }, ratelimit: { enabled: false } };
let app; let w;
try {
  app = createApp({ dbFile, dataDir: path.join(dir, 'data'), features: FEATURES, config: CONFIG });
  w = await world(app);
  let { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol');
  const g = await w.guild(alice, 'Porch', bob, carol);
  const general = g.general;
  const vc = await w.channel(alice, g.id, 'hangout', 'voice');
  const as = (u) => ({ token: u.token });
  const soon = (ms) => new Date(Date.now() + ms).toISOString();
  const schedule = (u, channelId, body) => call('POST', `/api/channels/${channelId}/scheduled`, { ...as(u), body });
  const events = (u, t) => w.seen((e) => e.t === t && Array.isArray(e.user_ids) && e.user_ids.map(String).includes(u.id));
  const messagesIn = async (u, channelId) => (await call('GET', `/api/channels/${channelId}/messages`, as(u))).body;

  // ---- validation ----
  for (const [body, error] of [
    [{ content: '', send_at: soon(60000) }, 'invalid_content'],
    [{ content: 'x'.repeat(2001), send_at: soon(60000) }, 'invalid_content'],
    [{ content: 7, send_at: soon(60000) }, 'invalid_content'],
    [{ content: 'hi' }, 'invalid_send_at'],
    [{ content: 'hi', send_at: 'tomorrow-ish' }, 'invalid_send_at'],
    [{ content: 'hi', send_at: soon(-60000) }, 'invalid_send_at'],
    [{ content: 'hi', send_at: soon(31 * 86400 * 1000) }, 'invalid_send_at'],
  ]) assert.equal((await schedule(alice, general.id, body)).body?.error, error, JSON.stringify(body).slice(0, 50));
  assert.equal((await schedule(alice, vc.id, { content: 'hi', send_at: soon(60000) })).body?.error, 'not_text_channel', 'not in a voice channel');
  const elsewhere = await w.guild(carol, 'Attic');
  assert.equal((await schedule(alice, elsewhere.general.id, { content: 'hi', send_at: soon(60000) })).status, 404, 'not in a channel you cannot see');
  assert.equal((await call('POST', `/api/channels/${general.id}/scheduled`, { body: { content: 'hi', send_at: soon(60000) } })).status, 401, 'needs a token');

  // ---- one for later: only alice knows ----
  await w.stream(alice);
  let r = await schedule(alice, general.id, { content: 'remember the soup', send_at: soon(3600000) });
  assert.equal(r.status, 201);
  const later = r.body;
  assert.equal(later.content, 'remember the soup');
  assert.equal(later.failed, null);
  assert.ok(Math.abs(Date.parse(later.send_at) - (Date.now() + 3600000)) < 5000, 'send_at is kept');
  assert.equal(events(alice, 'SCHEDULED_MESSAGE_CREATE').at(-1).d.id, later.id, 'alice hears of it');
  assert.ok(w.seen((e) => String(e.t).startsWith('SCHEDULED_')).every((e) => e.user_ids?.length === 1 && String(e.user_ids[0]) === alice.id), 'nobody else does');
  assert.deepEqual((await call('GET', '/api/users/@me/scheduled', as(bob))).body, [], 'bob lists nothing');
  assert.equal((await call('PATCH', `/api/users/@me/scheduled/${later.id}`, { ...as(bob), body: { content: 'x' } })).status, 404, 'bob cannot edit it');
  assert.equal((await call('DELETE', `/api/users/@me/scheduled/${later.id}`, as(bob))).status, 404, 'or delete it');
  assert.equal((await call('POST', `/api/users/@me/scheduled/${later.id}/send`, as(bob))).status, 404, 'or send it');
  assert.equal((await w.stream(bob)).ready.d.scheduled_messages.length, 0, 'bob\'s READY has none');
  assert.deepEqual((await w.stream(alice)).ready.d.scheduled_messages.map((s) => s.id), [later.id], 'alice\'s READY has it');

  // ---- edit ----
  r = await call('PATCH', `/api/users/@me/scheduled/${later.id}`, { ...as(alice), body: { content: 'remember the soup and bread' } });
  assert.equal(r.body.content, 'remember the soup and bread');
  assert.equal(r.body.send_at, later.send_at, 'the time stays when only the text changes');
  assert.equal((await call('PATCH', `/api/users/@me/scheduled/${later.id}`, { ...as(alice), body: { send_at: 'never' } })).body?.error, 'invalid_send_at');
  assert.equal(events(alice, 'SCHEDULED_MESSAGE_UPDATE').at(-1).d.content, 'remember the soup and bread');

  // ---- send now ----
  r = await call('POST', `/api/users/@me/scheduled/${later.id}/send`, as(alice));
  assert.equal(r.status, 201);
  assert.equal(r.body.content, 'remember the soup and bread');
  assert.equal(r.body.author.id, alice.id, 'sent as alice');
  assert.deepEqual((await call('GET', '/api/users/@me/scheduled', as(alice))).body, [], 'and no longer scheduled');
  assert.equal(events(alice, 'SCHEDULED_MESSAGE_DELETE').at(-1).d.sent, true);

  // ---- delete ----
  const doomed = (await schedule(alice, general.id, { content: 'never mind', send_at: soon(3600000) })).body;
  assert.equal((await call('DELETE', `/api/users/@me/scheduled/${doomed.id}`, as(alice))).status, 204);
  assert.equal(events(alice, 'SCHEDULED_MESSAGE_DELETE').at(-1).d.sent, false);

  // ---- sent on time, to the channel's audience ----
  const timed = (await schedule(alice, general.id, { content: 'dinner is ready', send_at: soon(300) })).body;
  await sleep(800);
  const sent = (await messagesIn(bob, general.id)).find((m) => m.content === 'dinner is ready');
  assert.ok(sent, 'bob sees the message once it is due');
  assert.equal(sent.author.id, alice.id);
  const create = w.seen((e) => e.t === 'MESSAGE_CREATE' && e.d.content === 'dinner is ready').at(-1);
  assert.ok(create && create.guild_id === g.id, 'MESSAGE_CREATE goes to the space');
  assert.ok(events(alice, 'SCHEDULED_MESSAGE_DELETE').some((e) => e.d.id === timed.id && e.d.sent === true && e.d.message_id === sent.id));
  assert.equal((await messagesIn(bob, general.id)).filter((m) => m.content === 'dinner is ready').length, 1, 'sent once');

  // ---- cannot be sent: kept as failed with the reason, not retried ----
  const secret = await w.channel(alice, g.id, 'secret');
  const lost = (await schedule(bob, secret.id, { content: 'psst', send_at: soon(300) })).body;
  assert.ok((await call('PUT', `/api/channels/${secret.id}/overwrites/${bob.id}`, { ...as(alice), body: { type: 'member', allow: [], deny: ['view_channel'] } })).status < 300);
  await sleep(800);
  const failedOne = (await call('GET', '/api/users/@me/scheduled', as(bob))).body.find((s) => s.id === lost.id);
  assert.ok(failedOne && typeof failedOne.failed === 'string' && failedOne.failed.length > 0, 'bob\'s message is marked failed with a reason: ' + JSON.stringify(failedOne));
  assert.equal(events(bob, 'SCHEDULED_MESSAGE_UPDATE').at(-1).d.failed, failedOne.failed, 'and bob is told');
  assert.equal((await messagesIn(alice, secret.id)).some((m) => m.content === 'psst'), false, 'nothing was posted');
  const updatesBefore = events(bob, 'SCHEDULED_MESSAGE_UPDATE').length;
  await sleep(400);
  assert.equal(events(bob, 'SCHEDULED_MESSAGE_UPDATE').length, updatesBefore, 'and it is not retried');
  assert.equal((await call('POST', `/api/users/@me/scheduled/${lost.id}/send`, as(bob))).status, 404, 'sending it now fails the same way');

  // a blocked DM: dave blocked alice after she scheduled
  const dave = await w.reg('dave');
  await w.join(g.id, alice, dave);
  const dm = (await call('POST', '/api/dms', { ...as(alice), body: { user_id: dave.id } })).body;
  const toDave = (await schedule(alice, dm.id, { content: 'hello dave', send_at: soon(300) })).body;
  assert.equal(toDave.channel_id, dm.id, 'DMs can be scheduled too');
  await call('PUT', `/api/users/@me/relationships/${alice.id}`, { ...as(dave), body: { type: 'blocked' } });
  await sleep(800);
  assert.ok((await call('GET', '/api/users/@me/scheduled', as(alice))).body.find((s) => s.id === toDave.id)?.failed, 'a DM to someone who blocked you fails');
  // editing a failed one puts it back in line
  await call('DELETE', `/api/users/@me/relationships/${alice.id}`, as(dave));
  r = await call('PATCH', `/api/users/@me/scheduled/${toDave.id}`, { ...as(alice), body: { send_at: soon(200) } });
  assert.equal(r.body.failed, null, 'editing clears the failure');
  await sleep(700);
  assert.ok((await messagesIn(dave, dm.id)).some((m) => m.content === 'hello dave'), 'and it is sent');

  // ---- the cap ----
  for (let i = (await call('GET', '/api/users/@me/scheduled', as(carol))).body.length; i < 50; i++) {
    assert.equal((await schedule(carol, general.id, { content: 'n' + i, send_at: soon(3600000) })).status, 201);
  }
  assert.equal((await schedule(carol, general.id, { content: 'one too many', send_at: soon(3600000) })).body?.error, 'limit_reached');

  // ---- deleting the channel takes its scheduled messages ----
  const scratch = await w.channel(alice, g.id, 'scratch');
  const gone = (await schedule(alice, scratch.id, { content: 'to the void', send_at: soon(3600000) })).body;
  assert.ok((await call('DELETE', `/api/channels/${scratch.id}`, as(alice))).status < 300);
  assert.equal((await call('GET', '/api/users/@me/scheduled', as(alice))).body.some((s) => s.id === gone.id), false);

  // ---- due while the server was down: sent when it starts ----
  const downtime = (await schedule(alice, general.id, { content: 'sent after the restart', send_at: soon(500) })).body;
  await w.closeStreams(); app.close(); app = null;
  await sleep(900);
  app = createApp({ dbFile, dataDir: path.join(dir, 'data'), features: FEATURES, config: CONFIG });
  w = await world(app); call = w.call;
  await sleep(400);
  assert.ok((await messagesIn(bob, general.id)).some((m) => m.content === 'sent after the restart'), 'a message due during downtime is sent at start');
  assert.equal((await call('GET', '/api/users/@me/scheduled', as(alice))).body.some((s) => s.id === downtime.id), false);

  console.log('scheduled check passed');
} finally {
  await w?.closeStreams();
  app?.close?.();
  rmDir(dir);
}
