// Acceptance check for FEATURES.md 3.18.4: calls in DMs and group DMs, with ringing.
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sleep } from './_kit.mjs';

const dir = tmpDir('calls');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['dms', 'relationships', 'moderation', 'overwrites', 'voice'], config: { voice: { ringSeconds: 1 } } });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave');
  const g = await w.guild(alice, 'Porch', bob, carol, dave);
  const vc = await w.channel(alice, g.id, 'hangout', 'voice');
  const as = (u) => ({ token: u.token });
  const dmAB = (await call('POST', '/api/dms', { ...as(alice), body: { user_id: bob.id } })).body;
  const dmAD = (await call('POST', '/api/dms', { ...as(alice), body: { user_id: dave.id } })).body;
  const group = (await call('POST', '/api/dms', { ...as(alice), body: { user_ids: [bob.id, carol.id] } })).body;
  const join = (u, channelId, extra = {}) => w.op(u, 4, { channel_id: channelId, ...extra });
  const callEvents = (channelId) => w.seen((e) => e.t === 'CALL_UPDATE' && e.d.channel_id === channelId);
  const lastCall = (channelId) => callEvents(channelId).at(-1)?.d;
  const sorted = (a) => [...a].sort();

  assert.equal((await join(alice, dmAB.id)).body?.error, 'not_connected', 'a call needs an open gateway');
  for (const u of [alice, bob, carol, dave]) await w.stream(u);

  // ---- a one-to-one call ----
  let r = await join(alice, dmAB.id);
  assert.ok(r.status < 300, 'alice starts a call in the DM: ' + JSON.stringify(r.body));
  assert.deepEqual(lastCall(dmAB.id), { channel_id: dmAB.id, active: true, ringing: [bob.id] }, 'it rings bob');
  const ev = callEvents(dmAB.id).at(-1);
  assert.deepEqual(sorted(ev.user_ids), sorted([alice.id, bob.id]), 'call events go to the DM\'s two people only');
  const vs = w.seen((e) => e.t === 'VOICE_STATE_UPDATE' && e.d.channel_id === dmAB.id).at(-1);
  assert.deepEqual(sorted(vs.user_ids), sorted([alice.id, bob.id]), 'so do voice states');
  assert.equal(vs.d.guild_id, null);
  const bobReady = (await w.stream(bob)).ready.d;
  assert.deepEqual(bobReady.calls, [{ channel_id: dmAB.id, active: true, ringing: [bob.id] }], 'READY tells a reconnecting bob he is being rung');
  assert.ok(bobReady.voice_states.some((s) => s.user_id === alice.id && s.channel_id === dmAB.id), 'and who is in the call');
  const carolReady = (await w.stream(carol)).ready.d;
  assert.deepEqual(carolReady.calls, [], 'carol hears nothing of it');
  assert.equal(carolReady.voice_states.some((s) => s.channel_id === dmAB.id), false);
  assert.equal((await call('POST', `/api/channels/${dmAB.id}/call/decline`, as(carol))).status, 404, 'an outsider cannot touch the call');
  assert.equal((await join(carol, dmAB.id)).body?.error, 'invalid_channel', 'or join it');
  assert.equal((await call('POST', `/api/channels/${dmAB.id}/call/decline`, as(bob))).status, 204);
  assert.deepEqual(lastCall(dmAB.id).ringing, [], 'declining stops the ringing');
  assert.equal(lastCall(dmAB.id).active, true, 'but the call goes on');
  assert.equal((await call('POST', `/api/channels/${dmAB.id}/call/ring`, as(bob))).status, 403, 'only someone in the call can ring');
  r = await call('POST', `/api/channels/${dmAB.id}/call/ring`, as(alice));
  assert.deepEqual(r.body.ringing, [bob.id], 'alice rings again');
  assert.ok((await join(bob, dmAB.id)).status < 300, 'bob answers');
  assert.deepEqual(lastCall(dmAB.id).ringing, [], 'answering stops the ringing');
  r = await w.op(alice, 5, { to_user_id: bob.id, channel_id: dmAB.id, signal: { type: 'offer', sdp: 'x' } });
  assert.ok(r.status < 300, 'signals pass between the two');
  const sig = w.seen((e) => e.t === 'VOICE_SIGNAL').at(-1);
  assert.deepEqual(sig.user_ids, [bob.id]);
  // camera and screen share in a DM call
  const mine = (u) => w.seen((e) => e.t === 'VOICE_STATE_UPDATE' && e.d.user_id === u.id).at(-1);
  assert.ok((await join(alice, dmAB.id, { video: true })).status < 300, 'a camera can be turned on in a DM call');
  assert.equal(mine(alice).d.video, true);
  assert.deepEqual(sorted(mine(alice).user_ids), sorted([alice.id, bob.id]), 'only the DM hears about it');
  assert.ok((await join(alice, dmAB.id, { streaming: true, muted: true })).status < 300, 'and a screen shared');
  assert.deepEqual([mine(alice).d.video, mine(alice).d.streaming, mine(alice).d.muted], [true, true, true], 'muting keeps the camera and the share');
  assert.equal(lastCall(dmAB.id).ringing.length, 0, 'changing video does not ring anyone');
  assert.equal((await join(alice, dmAB.id, { video: 'yes' })).body?.error, 'invalid_state', 'flags are booleans');
  assert.ok(!(await w.stream(carol)).ready.d.voice_states.some((s) => s.user_id === alice.id), 'carol never sees the call');
  assert.ok((await join(alice, dmAB.id, { video: false, streaming: false })).status < 300);

  // moving from a DM call to a voice channel tells the DM
  assert.ok((await join(alice, vc.id)).status < 300);
  const left = w.seen((e) => e.t === 'VOICE_STATE_UPDATE' && e.d.user_id === alice.id && e.d.channel_id === null).at(-1);
  assert.ok(left && sorted(left.user_ids).join() === sorted([alice.id, bob.id]).join(), 'the DM hears alice left');
  assert.equal(lastCall(dmAB.id).active, true, 'bob is still in the call');
  await join(alice, null);
  await join(bob, null);
  assert.deepEqual(lastCall(dmAB.id), { channel_id: dmAB.id, active: false, ringing: [] }, 'the call ends when the last one leaves');
  assert.deepEqual((await w.stream(bob)).ready.d.calls, []);
  assert.equal((await call('POST', `/api/channels/${dmAB.id}/call/decline`, as(bob))).status, 404, 'no call, nothing to decline');

  // ---- ringing times out ----
  await join(alice, dmAB.id);
  assert.deepEqual(lastCall(dmAB.id).ringing, [bob.id]);
  await sleep(1400);
  assert.deepEqual(lastCall(dmAB.id), { channel_id: dmAB.id, active: true, ringing: [] }, 'unanswered ringing stops on its own');
  await join(alice, null);

  // ---- blocking ----
  await join(alice, dmAD.id);
  await call('POST', `/api/channels/${dmAD.id}/call/decline`, as(dave));
  await call('PUT', `/api/users/@me/relationships/${alice.id}`, { ...as(dave), body: { type: 'blocked' } });
  r = await call('POST', `/api/channels/${dmAD.id}/call/ring`, as(alice));
  assert.equal(r.body?.error, 'blocked', 'someone already in the call cannot ring a person who blocked them');
  assert.deepEqual(lastCall(dmAD.id).ringing, [], 'and dave is not rung');
  await join(alice, null);
  assert.equal((await join(alice, dmAD.id)).body?.error, 'blocked', 'you cannot call someone who blocked you');
  assert.equal((await join(dave, dmAD.id)).body?.error, 'blocked', 'or someone you blocked');

  // ---- a group call ----
  await join(alice, group.id);
  assert.deepEqual(sorted(lastCall(group.id).ringing), sorted([bob.id, carol.id]), 'a group call rings everyone else');
  await join(bob, group.id);
  assert.deepEqual(lastCall(group.id).ringing, [carol.id]);
  assert.equal((await call('DELETE', `/api/dms/${group.id}/recipients/${carol.id}`, as(alice))).status, 204, 'carol is taken out of the group');
  assert.deepEqual(lastCall(group.id).ringing, [], 'and stops being rung');
  assert.equal((await join(carol, group.id)).body?.error, 'invalid_channel', 'and cannot join');
  await call('PUT', `/api/dms/${group.id}/recipients/${carol.id}`, as(alice));
  await join(carol, group.id);
  assert.equal((await call('DELETE', `/api/dms/${group.id}/recipients/${carol.id}`, as(carol))).status, 204, 'carol leaves the group while in the call');
  const gone = w.seen((e) => e.t === 'VOICE_STATE_UPDATE' && e.d.user_id === carol.id).at(-1);
  assert.equal(gone.d.channel_id, null, 'which takes her out of the call');
  // someone added during a call is told who is in it
  const toCarol = (t) => w.seen((e) => e.t === t && e.d.channel_id === group.id && e.user_ids?.length === 1 && String(e.user_ids[0]) === carol.id).length;
  const before = [toCarol('VOICE_STATE_UPDATE'), toCarol('CALL_UPDATE')];
  await call('PUT', `/api/dms/${group.id}/recipients/${carol.id}`, as(alice));
  assert.equal(toCarol('VOICE_STATE_UPDATE') - before[0], 2, 'a newcomer gets the states of the two in the call');
  assert.equal(toCarol('CALL_UPDATE') - before[1], 1, 'and the call itself');
  await join(carol, group.id);
  assert.ok(w.seen((e) => e.t === 'VOICE_STATE_UPDATE' && e.d.user_id === carol.id).at(-1).d.channel_id === group.id, 'and can join it');
  // disconnecting everyone ends it
  await w.closeStreams();
  await sleep(150);
  assert.deepEqual(lastCall(group.id), { channel_id: group.id, active: false, ringing: [] }, 'closing the last stream ends the call');

  // guild voice keeps working as before
  const a2 = await w.stream(alice);
  assert.ok(a2.ready.d.voice_states.every((s) => s.guild_id !== null || s.channel_id !== group.id));
  assert.ok((await join(alice, vc.id)).status < 300, 'guild voice still works');
  await w.stream(bob);
  await join(bob, vc.id);
  assert.equal((await call('PUT', `/api/channels/${vc.id}/overwrites/${bob.id}`, { ...as(alice), body: { type: 'member', allow: [], deny: ['view_channel'] } })).status < 300, true);
  const at = (u) => w.seen((e) => e.t === 'VOICE_STATE_UPDATE' && e.d.user_id === u.id).at(-1).d.channel_id;
  assert.equal(at(bob), null, 'losing sight of a voice channel takes you out of it');
  assert.equal(at(alice), vc.id, 'and leaves everyone else in it');

  console.log('calls check passed');
} finally {
  await w?.closeStreams();
  app?.close?.();
  rmDir(dir);
}
