// Acceptance check for FEATURES.md 3.16.4 (scheduled events).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, ISO } from './_kit.mjs';

const dir = tmpDir('w4-events');
let app; let w;
// The stage channel type is the voice feature's to register (3.16.5); this stand-in lets the events check create stage channels without it.
const stageType = { name: 'stagetype', setup(api) { api.hooks.channelTypes.stage = { text: false }; } };
const T = (mins) => new Date(Date.now() + mins * 60000).toISOString();
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', stageType, 'events'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Calendar', bob, carol, dave);
  const g2 = await w.guild(alice, 'Elsewhere');
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const planner = (await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name: 'Planner', permissions: ['manage_events'] } })).body;
  assert.ok(planner.permissions.includes('manage_events'), 'manage_events is a known permission');
  for (const u of [bob, dave]) assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${u.id}/roles/${planner.id}`, { token: alice.token })).status, 204);
  const vc = await w.channel(alice, g.id, 'lounge', 'voice'); const stage = await w.channel(alice, g.id, 'main-stage', 'stage'); const txt = g.general; const foreignVc = await w.channel(alice, g2.id, 'other-vc', 'voice');
  const A = await w.stream(alice); const C = await w.stream(carol); const E = await w.stream(eve);
  const create = (u, body, gid = g.id) => call('POST', `/api/guilds/${gid}/events`, { token: u.token, body });
  const patch = (u, id, body) => call('PATCH', `/api/events/${id}`, { token: u.token, body });
  const get = (u, id) => call('GET', `/api/events/${id}`, { token: u.token });
  const list = async (u, gid = g.id) => (await call('GET', `/api/guilds/${gid}/events`, { token: u.token })).body;
  const voiceEv = { name: 'Movie night', description: 'Popcorn', start_at: T(60), end_at: T(180), location_type: 'voice', channel_id: vc.id };

  // ---- create: permissions and validation ----
  assert.equal((await create(carol, voiceEv)).status, 403, 'needs manage_events');
  assert.equal((await create(eve, voiceEv)).status, 404, 'outsiders get 404');
  assert.equal((await call('POST', `/api/guilds/${g.id}/events`, { body: voiceEv })).status, 401);
  const bad = async (label, patchBody) => {
    const r = await create(bob, { ...voiceEv, ...patchBody }); assert.equal(r.status, 400, label + ' ' + JSON.stringify(r.body)); assert.equal(r.body.error, 'invalid_event', label);
  };
  await bad('empty name', { name: ' ' }); await bad('name over 100', { name: 'n'.repeat(101) }); await bad('description over 1000', { description: 'd'.repeat(1001) });
  await bad('start in the past', { start_at: T(-10), end_at: null }); await bad('start not a date', { start_at: 'tomorrow' }); await bad('missing start', { start_at: undefined });
  await bad('end before start', { end_at: T(30) }); await bad('end not a date', { end_at: 'later' });
  await bad('voice without channel', { channel_id: undefined }); await bad('voice in a text channel', { channel_id: txt.id }); await bad('voice type with a stage channel', { channel_id: stage.id });
  await bad('stage type with a voice channel', { location_type: 'stage', channel_id: vc.id }); await bad('channel of another guild', { channel_id: foreignVc.id });
  await bad('unknown location type', { location_type: 'moon' });
  await bad('external without location', { location_type: 'external', channel_id: undefined, location: undefined });
  await bad('external without end', { location_type: 'external', channel_id: undefined, location: 'Town hall', end_at: null });
  await bad('external location over 100', { location_type: 'external', channel_id: undefined, location: 'l'.repeat(101) });
  assert.equal(count('SELECT COUNT(*) AS n FROM guild_events WHERE guild_id = ?', g.id), 0, 'rejected events leave no rows');

  // ---- create: shapes and dispatch ----
  w.bus.clear();
  let r = await create(bob, voiceEv);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const ev1 = r.body;
  assert.deepEqual(Object.keys(ev1).sort(), ['channel_id', 'created_at', 'creator', 'description', 'end_at', 'guild_id', 'id', 'interested_count', 'location', 'location_type', 'name', 'start_at', 'status']);
  assert.equal(ev1.guild_id, g.id); assert.equal(ev1.name, 'Movie night'); assert.equal(ev1.description, 'Popcorn'); assert.equal(ev1.location_type, 'voice'); assert.equal(ev1.channel_id, vc.id);
  assert.equal(ev1.start_at, voiceEv.start_at); assert.equal(ev1.end_at, voiceEv.end_at); assert.match(ev1.created_at, ISO); assert.ok(!ev1.location, 'voice events carry no external location');
  assert.equal(ev1.status, 'scheduled'); assert.strictEqual(ev1.interested_count, 0); assert.deepEqual(ev1.creator, { id: bob.id, username: 'bob' });
  const ce = w.seen((p) => p.t === 'GUILD_EVENT_CREATE')[0];
  assert.ok(ce && ce.guild_id === g.id && ce.d.id === ev1.id && ce.d.name === 'Movie night', 'GUILD_EVENT_CREATE d = event, to the guild');
  await C.next((f) => f.t === 'GUILD_EVENT_CREATE' && f.d.id === ev1.id); await E.none((f) => f.t?.startsWith('GUILD_EVENT'), 300);
  r = await create(dave, { name: 'Keynote', start_at: T(30), location_type: 'stage', channel_id: stage.id });
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.end_at, null, 'end_at is optional for stage events'); assert.equal(r.body.description, '', 'description defaults to empty'); assert.equal(r.body.location_type, 'stage');
  const ev2 = r.body;
  r = await create(alice, { name: 'Picnic', start_at: T(600), end_at: T(700), location_type: 'external', location: 'Central Park' });
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.channel_id, null); assert.equal(r.body.location, 'Central Park');
  const ev3 = r.body;
  r = await create(alice, { name: 'x'.repeat(100), description: 'd'.repeat(1000), start_at: T(5), location_type: 'voice', channel_id: vc.id });
  assert.equal(r.status, 201, 'limits are inclusive'); const evMax = r.body;

  // ---- read ----
  r = await list(carol);
  assert.deepEqual(r.map((e) => e.id), [evMax.id, ev2.id, ev1.id, ev3.id], 'soonest first');
  assert.equal((await call('GET', `/api/guilds/${g.id}/events`, { token: eve.token })).status, 404, 'listing is for members');
  assert.deepEqual((await get(carol, ev1.id)).body, ev1, 'GET one event');
  assert.equal((await get(eve, ev1.id)).status, 404, 'outsiders get 404'); assert.equal((await get(carol, '99999999')).status, 404);
  assert.deepEqual(await list(alice, g2.id), [], 'other guilds see nothing');

  // ---- patch ----
  assert.equal((await patch(carol, ev1.id, { name: 'Hijack' })).status, 403, 'neither creator nor manager');
  assert.equal((await patch(eve, ev1.id, { name: 'Hijack' })).status, 404);
  assert.equal((await patch(bob, '99999999', { name: 'x' })).status, 404);
  w.bus.clear();
  r = await patch(bob, ev1.id, { name: 'Movie night II', description: 'Snacks', start_at: T(90), end_at: T(200) });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.name, 'Movie night II'); assert.equal(r.body.description, 'Snacks'); assert.notEqual(r.body.start_at, ev1.start_at);
  const ue = w.seen((p) => p.t === 'GUILD_EVENT_UPDATE')[0];
  assert.ok(ue && ue.guild_id === g.id && ue.d.id === ev1.id && ue.d.name === 'Movie night II', 'GUILD_EVENT_UPDATE d = event');
  assert.equal((await patch(bob, ev1.id, { start_at: T(-5) })).body.error, 'invalid_event', 'patched values are validated like created ones');
  assert.equal((await patch(bob, ev1.id, { end_at: T(1) })).status, 400, 'end must stay after start');
  assert.equal((await patch(bob, ev1.id, { location_type: 'external' })).status, 400, 'switching to external needs a location');
  assert.equal((await patch(bob, ev1.id, { name: '' })).body.error, 'invalid_event');
  assert.equal((await patch(alice, ev3.id, { end_at: null })).status, 400, 'external events keep an end');
  assert.equal((await patch(alice, ev3.id, { location: 'Riverside' })).body.location, 'Riverside', 'owner edits any event');
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/${dave.id}/roles/${planner.id}`, { token: alice.token })).status, 204);
  assert.equal((await patch(dave, ev2.id, { name: 'Keynote!' })).status, 200, 'a creator keeps editing without the permission');
  assert.equal((await create(dave, voiceEv)).status, 403, 'but cannot create any more');

  // ---- status transitions ----
  w.bus.clear();
  for (const [from, to, ok] of [['scheduled', 'completed', false], ['scheduled', 'bogus', false], ['scheduled', 'scheduled', false]]) {
    r = await patch(bob, ev1.id, { status: to });
    assert.equal(r.status, 400, `${from} -> ${to}`); assert.equal(r.body.error, 'invalid_status');
  }
  r = await patch(bob, ev1.id, { status: 'active' });
  assert.equal(r.status, 200); assert.equal(r.body.status, 'active', 'scheduled -> active');
  assert.ok(w.seen((p) => p.t === 'GUILD_EVENT_UPDATE' && p.d.id === ev1.id && p.d.status === 'active').length === 1);
  assert.equal((await patch(bob, ev1.id, { status: 'scheduled' })).body.error, 'invalid_status', 'active -> scheduled');
  assert.equal((await patch(bob, ev1.id, { status: 'canceled' })).body.error, 'invalid_status', 'active -> canceled');
  assert.ok((await list(carol)).some((e) => e.id === ev1.id && e.status === 'active'), 'active events are listed');
  assert.equal((await patch(bob, ev1.id, { status: 'completed' })).body.status, 'completed', 'active -> completed');
  assert.equal((await patch(bob, ev1.id, { status: 'active' })).body.error, 'invalid_status', 'completed is final');
  assert.ok(!(await list(carol)).some((e) => e.id === ev1.id), 'completed events leave the list');
  assert.equal((await get(carol, ev1.id)).body.status, 'completed', 'but can still be read');
  assert.equal((await patch(dave, ev2.id, { status: 'canceled' })).body.status, 'canceled', 'scheduled -> canceled');
  assert.ok(!(await list(carol)).some((e) => e.id === ev2.id));

  // ---- rsvp ----
  assert.equal((await call('PUT', `/api/events/${ev3.id}/rsvp`, { token: eve.token })).status, 404, 'members only');
  w.bus.clear();
  assert.equal((await call('PUT', `/api/events/${ev3.id}/rsvp`, { token: carol.token })).status, 204);
  const gu = w.seen((p) => p.t === 'GUILD_EVENT_UPDATE' && p.d.id === ev3.id)[0];
  assert.ok(gu && gu.guild_id === g.id && gu.d.interested_count === 1, 'GUILD_EVENT_UPDATE carries the new count');
  const rs = w.seen((p) => p.t === 'EVENT_RSVP_UPDATE')[0];
  assert.deepEqual(rs && rs.d, { event_id: ev3.id, guild_id: g.id, interested: true }, 'EVENT_RSVP_UPDATE to the caller');
  assert.deepEqual(rs.user_ids, [carol.id], 'only the caller'); await C.next((f) => f.t === 'EVENT_RSVP_UPDATE' && f.d.event_id === ev3.id);
  assert.equal((await call('PUT', `/api/events/${ev3.id}/rsvp`, { token: carol.token })).status, 204, 'repeat is harmless');
  assert.equal((await get(bob, ev3.id)).body.interested_count, 1, 'counted once');
  assert.equal((await call('PUT', `/api/events/${ev3.id}/rsvp`, { token: dave.token })).status, 204);
  const users = await call('GET', `/api/events/${ev3.id}/users`, { token: bob.token });
  assert.equal(users.status, 200); assert.deepEqual(users.body.map((u) => u.username).sort(), ['carol', 'dave']); assert.ok(users.body.every((u) => u.id && u.username), 'user objects');
  assert.equal((await call('GET', `/api/events/${ev3.id}/users`, { token: eve.token })).status, 404);
  const C2 = await w.stream(carol);
  assert.deepEqual(C2.ready.d.event_rsvps, [ev3.id], 'READY carries the caller\'s event_rsvps');
  assert.deepEqual(C2.ready.d.guilds.find((x) => x.id === g.id).events.map((e) => e.id).sort(), [ev3.id, evMax.id].sort(), 'guildExtras: events (scheduled and active only)');
  assert.equal(C2.ready.d.guilds.find((x) => x.id === g.id).events.find((e) => e.id === ev3.id).interested_count, 2);
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/events/${ev3.id}/rsvp`, { token: carol.token })).status, 204);
  assert.deepEqual(w.seen((p) => p.t === 'EVENT_RSVP_UPDATE')[0].d, { event_id: ev3.id, guild_id: g.id, interested: false });
  assert.equal(w.seen((p) => p.t === 'GUILD_EVENT_UPDATE' && p.d.id === ev3.id)[0].d.interested_count, 1);
  assert.equal((await call('DELETE', `/api/events/${ev3.id}/rsvp`, { token: carol.token })).status, 204, 'removing twice is harmless');
  assert.equal((await call('GET', `/api/events/${ev3.id}/users`, { token: bob.token })).body.length, 1);

  // ---- delete ----
  assert.equal((await call('DELETE', `/api/events/${ev3.id}`, { token: carol.token })).status, 403);
  assert.equal((await call('DELETE', `/api/events/${ev3.id}`, { token: eve.token })).status, 404);
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/events/${ev3.id}`, { token: alice.token })).status, 204);
  const de = w.seen((p) => p.t === 'GUILD_EVENT_DELETE')[0];
  assert.deepEqual(de && de.d, { id: ev3.id, guild_id: g.id }, 'GUILD_EVENT_DELETE { id, guild_id }'); assert.equal(de.guild_id, g.id);
  await A.next((f) => f.t === 'GUILD_EVENT_DELETE' && f.d.id === ev3.id);
  assert.equal((await get(alice, ev3.id)).status, 404); assert.equal(count('SELECT COUNT(*) AS n FROM event_rsvps WHERE event_id = ?', ev3.id), 0, 'rsvps go with the event');

  // ---- limit: at most 100 scheduled or active per guild ----
  const open = (await list(alice)).length;
  const made = [];
  for (let i = open; i < 100; i++) { const x = await create(alice, { name: 'bulk ' + i, start_at: T(1000 + i), location_type: 'voice', channel_id: vc.id }); assert.equal(x.status, 201, 'bulk ' + i); made.push(x.body); }
  assert.equal((await list(alice)).length, 100);
  r = await create(alice, { name: 'one too many', start_at: T(5000), location_type: 'voice', channel_id: vc.id });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'limit_reached');
  assert.equal((await patch(alice, made[0].id, { status: 'canceled' })).status, 200);
  assert.equal((await create(alice, { name: 'fits now', start_at: T(5000), location_type: 'voice', channel_id: vc.id })).status, 201, 'canceled events free a slot');
  assert.equal((await create(alice, { name: 'other guild is separate', start_at: T(5), location_type: 'external', location: 'Pier', end_at: T(50) }, g2.id)).status, 201, 'the limit is per guild');

  // ---- cascade ----
  assert.equal(app.store.deleteGuild(g.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM guild_events WHERE guild_id = ?', g.id), 0, 'deleting the guild removes events');
  assert.equal(count('SELECT COUNT(*) AS n FROM event_rsvps WHERE event_id NOT IN (SELECT id FROM guild_events)'), 0, 'and their rsvps');

  console.log('w4-events check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
