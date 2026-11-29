// Acceptance check for FEATURES.md 3.16.5 (voice video, screen share and stage; server side only).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sleep, ISO } from './_kit.mjs';

const dir = tmpDir('w4-voice3');
let app; let w;
const busStates = []; // everything emitted on bus 'voice-state'
const tapFeature = { name: 'voicetap', setup(api) { api.bus.on('voice-state', (s) => busStates.push(JSON.parse(JSON.stringify(s)))); } };
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'overwrites', 'voice', tapFeature] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Auditorium', bob, carol, dave);
  const mod = (await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name: 'Host', permissions: ['manage_channels'] } })).body;
  assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${dave.id}/roles/${mod.id}`, { token: alice.token })).status, 204);
  const vc = await w.channel(alice, g.id, 'lounge', 'voice');
  let r = await call('POST', `/api/guilds/${g.id}/channels`, { token: alice.token, body: { name: 'main-stage', type: 'stage' } });
  assert.equal(r.status, 201, 'stage is a registered channel type: ' + JSON.stringify(r.body)); assert.equal(r.body.type, 'stage');
  const st = r.body;
  assert.equal((await call('GET', `/api/channels/${st.id}/messages`, { token: alice.token })).body.error, 'not_text_channel', 'stage has no text messages');
  const txt = g.general;
  const A = await w.stream(alice); const B = await w.stream(bob); const C = await w.stream(carol); const D = await w.stream(dave); const E = await w.stream(eve);
  const op4 = (u, d) => w.op(u, 4, d);
  const patchMe = (u, cid, body) => call('PATCH', `/api/channels/${cid}/voice-states/@me`, { token: u.token, body });
  const patchUser = (u, cid, target, body) => call('PATCH', `/api/channels/${cid}/voice-states/${target.id}`, { token: u.token, body });
  const lastState = (uid) => [...busStates].reverse().find((s) => s.user_id === uid);
  const stateKeys = ['channel_id', 'deafened', 'guild_id', 'muted', 'request_to_speak_at', 'streaming', 'suppress', 'user_id', 'video'];

  // ---- joining voice with the new fields ----
  w.bus.clear(); busStates.length = 0;
  r = await op4(bob, { channel_id: vc.id, muted: false, deafened: false, video: false, streaming: false });
  assert.equal(r.status, 204, JSON.stringify(r.body));
  let ev = w.seen((p) => p.t === 'VOICE_STATE_UPDATE')[0];
  assert.ok(ev && ev.guild_id === g.id, 'VOICE_STATE_UPDATE goes to the guild');
  assert.deepEqual(Object.keys(ev.d).sort(), stateKeys, 'voice state shape'); assert.strictEqual(ev.d.video, false); assert.strictEqual(ev.d.streaming, false); assert.strictEqual(ev.d.suppress, false, 'voice channels do not suppress'); assert.strictEqual(ev.d.request_to_speak_at, null);
  assert.equal(busStates.length, 1, 'one bus voice-state event per change'); assert.deepEqual(busStates[0], ev.d, 'the bus event is the state');
  await A.next((f) => f.t === 'VOICE_STATE_UPDATE' && f.d.user_id === bob.id && f.d.channel_id === vc.id);
  r = await op4(bob, { channel_id: vc.id, muted: false, deafened: false, video: true, streaming: false });
  assert.equal(r.status, 204); assert.strictEqual(lastState(bob.id).video, true, 'video on'); assert.strictEqual(lastState(bob.id).streaming, false);
  await op4(bob, { channel_id: vc.id, muted: false, deafened: false, video: true, streaming: true });
  assert.strictEqual(lastState(bob.id).streaming, true, 'screen share on'); assert.strictEqual(lastState(bob.id).video, true);
  await C.next((f) => f.t === 'VOICE_STATE_UPDATE' && f.d.user_id === bob.id && f.d.streaming === true);
  for (const bad of [{ video: 'yes' }, { streaming: 1 }, { video: null }, { streaming: 'true' }]) {
    r = await op4(bob, { channel_id: vc.id, muted: false, deafened: false, ...bad });
    assert.equal(r.status, 400, JSON.stringify(bad)); assert.equal(r.body.error, 'invalid_state', 'non-boolean ' + Object.keys(bad)[0]);
  }
  assert.strictEqual(lastState(bob.id).streaming, true, 'a rejected update changes nothing');
  r = await op4(bob, { channel_id: txt.id, muted: false, deafened: false });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_channel', 'text channels cannot be joined');
  assert.equal((await op4(bob, { channel_id: '99999999' })).body.error, 'invalid_channel', 'unknown channel');
  const ready = (await w.stream(carol)).ready.d;
  assert.ok(ready.voice_states.some((s) => s.user_id === bob.id && s.video === true && s.streaming === true && s.suppress === false), 'READY voice_states carry the new fields');

  // ---- stage: joining, suppression ----
  busStates.length = 0; w.bus.clear();
  r = await op4(bob, { channel_id: st.id, muted: false, deafened: false, video: true, streaming: true });
  assert.equal(r.status, 204, 'moving from voice to a stage');
  const joined = lastState(bob.id);
  assert.equal(joined.channel_id, st.id); assert.strictEqual(joined.suppress, true, 'joining a stage suppresses'); assert.strictEqual(joined.video, false, 'suppressed users have no video'); assert.strictEqual(joined.streaming, false, 'or screen share'); assert.strictEqual(joined.request_to_speak_at, null);
  assert.ok(w.seen((p) => p.t === 'VOICE_STATE_UPDATE' && p.d.user_id === bob.id && p.d.channel_id === st.id && p.d.suppress === true).length >= 1);
  await op4(carol, { channel_id: st.id, muted: false, deafened: false });
  await op4(dave, { channel_id: st.id, muted: false, deafened: false });
  assert.strictEqual(lastState(dave.id).suppress, true, 'moderators are suppressed on join as well');

  // ---- stage: request to speak and self-unsuppress ----
  assert.equal((await patchMe(alice, st.id, { suppress: true })).body.error, 'not_in_channel', 'the caller must be in that stage');
  assert.equal((await patchMe(bob, vc.id, { request_to_speak: true })).body.error, 'not_in_channel', 'a stage route on a channel the caller is not in');
  assert.equal((await patchMe(eve, st.id, { suppress: true })).status, 404, 'outsiders get 404');
  w.bus.clear();
  r = await patchMe(bob, st.id, { request_to_speak: true });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(Object.keys(r.body).sort(), stateKeys); assert.match(r.body.request_to_speak_at, ISO); assert.strictEqual(r.body.suppress, true);
  assert.ok(w.seen((p) => p.t === 'VOICE_STATE_UPDATE' && p.d.user_id === bob.id && p.d.request_to_speak_at)[0], 'the request is dispatched');
  assert.match(lastState(bob.id).request_to_speak_at, ISO, 'and emitted on the bus');
  await D.next((f) => f.t === 'VOICE_STATE_UPDATE' && f.d.user_id === bob.id && f.d.request_to_speak_at);
  r = await patchMe(bob, st.id, { request_to_speak: false }); assert.equal(r.status, 200); assert.strictEqual(r.body.request_to_speak_at, null, 'lowering the hand');
  r = await patchMe(bob, st.id, { suppress: false });
  assert.equal(r.status, 403); assert.equal(r.body.error, 'forbidden', 'only managers unsuppress themselves');
  r = await patchMe(dave, st.id, { suppress: false });
  assert.equal(r.status, 200, 'a manager unsuppresses themselves'); assert.strictEqual(r.body.suppress, false);
  assert.strictEqual(lastState(dave.id).suppress, false);

  // ---- stage: moderating others ----
  assert.equal((await patchUser(carol, st.id, bob, { suppress: false })).status, 403, 'needs manage_channels');
  assert.equal((await patchUser(dave, st.id, alice, { suppress: false })).body.error, 'not_in_channel', 'target must be in the stage');
  assert.equal((await patchUser(eve, st.id, bob, { suppress: false })).status, 404);
  assert.equal((await patchUser(dave, st.id, bob, { suppress: 'no' })).status, 400, 'suppress must be boolean');
  await patchMe(bob, st.id, { request_to_speak: true });
  w.bus.clear();
  r = await patchUser(dave, st.id, bob, { suppress: false });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.suppress, false); assert.strictEqual(r.body.request_to_speak_at, null, 'unsuppressing clears the request'); assert.equal(r.body.user_id, bob.id);
  assert.ok(w.seen((p) => p.t === 'VOICE_STATE_UPDATE' && p.d.user_id === bob.id && p.d.suppress === false).length === 1, 'dispatched');
  await op4(bob, { channel_id: st.id, muted: false, deafened: false, video: true, streaming: true });
  assert.strictEqual(lastState(bob.id).video, true, 'unsuppressed speakers may use video'); assert.strictEqual(lastState(bob.id).streaming, true); assert.strictEqual(lastState(bob.id).suppress, false, 'op 4 does not re-suppress');
  r = await patchUser(dave, st.id, bob, { suppress: true });
  assert.equal(r.status, 200); assert.strictEqual(r.body.suppress, true); assert.strictEqual(r.body.video, false, 'moving to the audience stops video'); assert.strictEqual(r.body.streaming, false, 'and sharing');
  assert.equal((await patchMe(carol, st.id, { suppress: true })).status, 200, 'anyone may suppress (lower) themselves');

  // ---- stage instances ----
  assert.equal((await call('PUT', `/api/channels/${st.id}/stage`, { token: bob.token, body: { topic: 'AMA' } })).status, 403, 'needs manage_channels');
  assert.equal((await call('PUT', `/api/channels/${st.id}/stage`, { token: eve.token, body: { topic: 'AMA' } })).status, 404);
  for (const topic of ['', '   ', 'x'.repeat(121), 5]) assert.equal((await call('PUT', `/api/channels/${st.id}/stage`, { token: dave.token, body: { topic } })).status, 400, 'topic ' + JSON.stringify(topic).slice(0, 12));
  r = await call('PUT', `/api/channels/${vc.id}/stage`, { token: dave.token, body: { topic: 'nope' } });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'not_stage', 'only stage channels host stages');
  w.bus.clear();
  r = await call('PUT', `/api/channels/${st.id}/stage`, { token: dave.token, body: { topic: ' Ask me anything ' } });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(r.body, { channel_id: st.id, guild_id: g.id, topic: 'Ask me anything' });
  let si = w.seen((p) => p.t === 'STAGE_INSTANCE_UPDATE')[0];
  assert.ok(si && si.guild_id === g.id, 'STAGE_INSTANCE_UPDATE to the guild'); assert.deepEqual(si.d, { channel_id: st.id, guild_id: g.id, topic: 'Ask me anything' });
  await C.next((f) => f.t === 'STAGE_INSTANCE_UPDATE' && f.d.topic === 'Ask me anything');
  assert.equal((await call('PUT', `/api/channels/${st.id}/stage`, { token: dave.token, body: { topic: 'x'.repeat(120) } })).status, 200, '120 is allowed, and a second PUT replaces the topic');
  const gx = (await w.stream(eve)).ready.d.guilds; assert.equal(gx.length, 0);
  const gxd = (await w.stream(carol)).ready.d.guilds.find((x) => x.id === g.id);
  assert.deepEqual(gxd.stage_instances, [{ channel_id: st.id, guild_id: g.id, topic: 'x'.repeat(120) }], 'guildExtras: stage_instances');
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/channels/${st.id}/stage`, { token: bob.token })).status, 403);
  assert.equal((await call('DELETE', `/api/channels/${st.id}/stage`, { token: dave.token })).status, 204);
  si = w.seen((p) => p.t === 'STAGE_INSTANCE_UPDATE')[0];
  assert.deepEqual(si && si.d, { channel_id: st.id, guild_id: g.id, topic: null }, 'ending dispatches topic null');
  assert.deepEqual((await w.stream(carol)).ready.d.guilds.find((x) => x.id === g.id).stage_instances, [], 'no stage instance after it ended');

  // ---- a stage ends when its last participant leaves ----
  await call('PUT', `/api/channels/${st.id}/stage`, { token: dave.token, body: { topic: 'Closing soon' } });
  w.bus.clear(); busStates.length = 0;
  for (const u of [bob, carol]) assert.equal((await op4(u, { channel_id: null })).status, 204, 'leave');
  assert.ok(w.seen((p) => p.t === 'VOICE_STATE_UPDATE' && p.d.channel_id === null && p.d.user_id === bob.id).length === 1, 'leaving dispatches channel_id null');
  assert.ok(busStates.some((s) => s.user_id === bob.id && s.channel_id === null), 'and emits it on the bus');
  assert.equal(w.seen((p) => p.t === 'STAGE_INSTANCE_UPDATE').length, 0, 'the stage lives while someone is in it');
  assert.equal((await op4(dave, { channel_id: null })).status, 204);
  si = w.seen((p) => p.t === 'STAGE_INSTANCE_UPDATE' && p.d.topic === null)[0];
  assert.ok(si && si.d.channel_id === st.id && si.guild_id === g.id, 'STAGE_INSTANCE_UPDATE topic null when the last participant leaves');

  // ---- disconnect leaves voice (the onDisconnect path) ----
  const frank = await w.reg('frank'); await w.join(g.id, alice, frank);
  const F = await w.stream(frank);
  assert.equal((await op4(frank, { channel_id: vc.id, muted: false, deafened: false })).status, 204);
  busStates.length = 0;
  await F.close();
  await sleep(500);
  assert.ok(busStates.some((s) => s.user_id === frank.id && s.channel_id === null), 'the last connection closing leaves voice and emits it');

  // ---- private channels apply to voice and stage ----
  const priv = (await call('POST', `/api/guilds/${g.id}/channels`, { token: alice.token, body: { name: 'green-room', type: 'stage' } })).body;
  assert.equal((await call('PUT', `/api/channels/${priv.id}/overwrites/${g.id}`, { token: alice.token, body: { type: 'everyone', allow: [], deny: ['view_channel'] } })).status, 200);
  r = await op4(bob, { channel_id: priv.id, muted: false, deafened: false });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_channel', 'a private stage cannot be joined without access');
  assert.equal((await patchMe(bob, priv.id, { request_to_speak: true })).status, 404, 'nor addressed through REST');
  const privVc = await w.channel(alice, g.id, 'vip-voice', 'voice');
  await call('PUT', `/api/channels/${privVc.id}/overwrites/${g.id}`, { token: alice.token, body: { type: 'everyone', allow: [], deny: ['view_channel'] } });
  assert.equal((await op4(bob, { channel_id: privVc.id })).body.error, 'invalid_channel', 'same for voice channels');
  assert.equal((await op4(alice, { channel_id: privVc.id, muted: false, deafened: false })).status, 204, 'the owner may join');
  assert.equal((await op4(alice, { channel_id: priv.id, muted: false, deafened: false })).status, 204);
  assert.strictEqual(lastState(alice.id).suppress, true, 'even the owner starts in the audience'); void E;

  console.log('w4-voice3 check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
