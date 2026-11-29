// Acceptance check for FEATURES.md 3.2 (voice).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sameIds } from './_kit.mjs';

const dir = tmpDir('voice'); const dir2 = tmpDir('voice2');
let app; let w; let app2; let w2;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['voice'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave');
  const g = await w.guild(alice, 'Voice Guild', bob, carol);
  const g2 = await w.guild(dave, 'Elsewhere');
  const v1 = await w.channel(alice, g.id, 'Lounge', 'voice'); const v2 = await w.channel(alice, g.id, 'Booth', 'voice');
  const dv = await w.channel(dave, g2.id, 'Far', 'voice');
  const text = g.general;

  // ---- config endpoint ----
  let r = await call('GET', '/api/voice/config', { token: alice.token });
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ice_servers: [] }, 'no third-party servers by default');

  const A = await w.stream(alice); const B = await w.stream(bob); const C = await w.stream(carol); const D = await w.stream(dave);
  assert.deepEqual(A.ready.d.voice_states, [], 'READY.voice_states is empty when nobody is in voice');

  const st = (uid, cid, muted, deafened) => (f) => f.t === 'VOICE_STATE_UPDATE' && f.d.user_id === uid && f.d.channel_id === cid && (muted === undefined || f.d.muted === muted) && (deafened === undefined || f.d.deafened === deafened);
  const guildSeen = (pred) => Promise.all([A, B, C].map((s) => s.next(pred)));

  // ---- join ----
  w.bus.clear();
  r = await w.op(alice, 4, { channel_id: v1.id, muted: false, deafened: false });
  assert.equal(r.status, 204, 'join is 204');
  const [ja] = await guildSeen(st(alice.id, v1.id, false, false));
  assert.deepEqual(ja.d, { guild_id: g.id, channel_id: v1.id, user_id: alice.id, muted: false, deafened: false, video: false, streaming: false, suppress: false, request_to_speak_at: null }, 'state shape (3.16.5 superset)');
  await D.none((f) => f.t === 'VOICE_STATE_UPDATE' && f.d.user_id === alice.id);
  const ev = w.seen((p) => p.t === 'VOICE_STATE_UPDATE' && p.d.user_id === alice.id)[0];
  assert.ok(ev && ev.guild_id === g.id && !ev.user_ids, 'VOICE_STATE_UPDATE goes to the guild');

  await w.op(bob, 4, { channel_id: v1.id, muted: false, deafened: false });
  await guildSeen(st(bob.id, v1.id, false, false));

  // mute / deafen only
  assert.equal((await w.op(bob, 4, { channel_id: v1.id, muted: true, deafened: false })).status, 204);
  const [mu] = await guildSeen(st(bob.id, v1.id, true, false));
  assert.equal(mu.d.muted, true, 'mute-only change dispatches');
  await w.op(bob, 4, { channel_id: v1.id, muted: true, deafened: true });
  const [de] = await guildSeen(st(bob.id, v1.id, true, true));
  assert.equal(de.d.deafened, true, 'deafen-only change dispatches');
  await w.op(bob, 4, { channel_id: v1.id, muted: false, deafened: false });
  await guildSeen(st(bob.id, v1.id, false, false));

  // ---- invalid_channel ----
  for (const bad of ['123456789012', text.id, dv.id]) {
    r = await w.op(alice, 4, { channel_id: bad, muted: false, deafened: false });
    assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_channel', 'unknown, non-voice or inaccessible channel: ' + bad);
  }
  assert.equal((await w.op(null, 4, { channel_id: v1.id, muted: false, deafened: false })).status, 401);

  // ---- signalling ----
  const offer = { type: 'offer', sdp: 'v=0 fake sdp' };
  w.bus.clear();
  assert.equal((await w.op(alice, 5, { to_user_id: bob.id, channel_id: v1.id, signal: offer })).status, 204);
  const sig = await B.next((f) => f.t === 'VOICE_SIGNAL');
  assert.deepEqual(sig.d, { from_user_id: alice.id, channel_id: v1.id, signal: offer }, 'signal payload');
  const sigEv = w.seen((p) => p.t === 'VOICE_SIGNAL')[0];
  assert.deepEqual(sigEv.user_ids, [bob.id], 'VOICE_SIGNAL targets only the recipient'); assert.ok(!sigEv.guild_id);
  await Promise.all([A.none((f) => f.t === 'VOICE_SIGNAL'), C.none((f) => f.t === 'VOICE_SIGNAL')]);
  assert.equal((await w.op(bob, 5, { to_user_id: alice.id, channel_id: v1.id, signal: { type: 'answer', sdp: 'x'.repeat(10000) } })).status, 204, 'a 10 KB signal is fine');
  assert.equal((await w.op(bob, 5, { to_user_id: alice.id, channel_id: v1.id, signal: { type: 'offer', sdp: 'x'.repeat(30000) } })).status, 204, 'so is a 30 KB offer (audio, cameras and screens both ways)');
  assert.equal((await A.next((f) => f.t === 'VOICE_SIGNAL')).d.signal.type, 'answer');
  assert.equal((await w.op(alice, 5, { to_user_id: bob.id, channel_id: v1.id, signal: { type: 'candidate', candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host' } })).status, 204);
  assert.equal((await B.next((f) => f.t === 'VOICE_SIGNAL')).d.signal.candidate, 'candidate:1 1 udp 1 1.2.3.4 5 typ host');

  for (const bad of ['just text', null, 42, { type: 'offer', sdp: 'x'.repeat(50000) }]) {
    r = await w.op(alice, 5, { to_user_id: bob.id, channel_id: v1.id, signal: bad });
    assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_signal', 'bad signal ' + String(bad).slice(0, 12));
  }
  r = await w.op(alice, 5, { to_user_id: carol.id, channel_id: v1.id, signal: offer });
  assert.equal(r.body.error, 'not_in_channel', 'recipient not in the channel');
  r = await w.op(carol, 5, { to_user_id: alice.id, channel_id: v1.id, signal: offer });
  assert.equal(r.body.error, 'not_in_channel', 'sender not in voice');
  r = await w.op(alice, 5, { to_user_id: bob.id, channel_id: v2.id, signal: offer });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'not_in_channel', 'neither is in that channel');
  r = await w.op(alice, 5, { to_user_id: '999999999999', channel_id: v1.id, signal: offer });
  assert.equal(r.body.error, 'not_in_channel', 'unknown recipient');

  // ---- move ----
  assert.equal((await w.op(alice, 4, { channel_id: v2.id, muted: false, deafened: false })).status, 204);
  await guildSeen(st(alice.id, v2.id, false, false));
  r = await w.op(alice, 5, { to_user_id: bob.id, channel_id: v1.id, signal: offer });
  assert.equal(r.body.error, 'not_in_channel', 'alice left the old channel when she moved');
  r = await w.op(alice, 5, { to_user_id: bob.id, channel_id: v2.id, signal: offer });
  assert.equal(r.body.error, 'not_in_channel', 'bob is not in the new channel yet');
  await w.op(bob, 4, { channel_id: v2.id, muted: false, deafened: false });
  await guildSeen(st(bob.id, v2.id, false, false));
  assert.equal((await w.op(alice, 5, { to_user_id: bob.id, channel_id: v2.id, signal: offer })).status, 204, 'both in the same channel now');
  await B.next((f) => f.t === 'VOICE_SIGNAL' && f.d.channel_id === v2.id);

  // ---- READY voice_states ----
  await w.op(carol, 4, { channel_id: v1.id, muted: true, deafened: false });
  await guildSeen(st(carol.id, v1.id, true, false));
  assert.equal((await w.op(dave, 4, { channel_id: dv.id, muted: false, deafened: false })).status, 204);
  await D.next(st(dave.id, dv.id));
  const C2 = await w.stream(carol);
  const vs = C2.ready.d.voice_states;
  assert.ok(sameIds(vs.map((s) => s.user_id), [alice.id, bob.id, carol.id]), 'READY lists voice states of the caller guilds only, one per user');
  assert.equal(vs.find((s) => s.user_id === alice.id).channel_id, v2.id);
  assert.equal(vs.find((s) => s.user_id === carol.id).muted, true);
  assert.ok(vs.every((s) => s.guild_id === g.id), 'every state names its guild');

  // ---- leave and disconnect ----
  assert.equal((await w.op(alice, 4, { channel_id: null, muted: false, deafened: false })).status, 204);
  const [left] = await guildSeen(st(alice.id, null));
  assert.equal(left.d.guild_id, g.id); assert.equal(left.d.channel_id, null, 'leave dispatches channel_id null');
  w.bus.clear();
  await B.close(); w.open.splice(w.open.indexOf(B), 1);
  const gone = await A.next(st(bob.id, null), 5000);
  assert.equal(gone.d.guild_id, g.id, 'disconnect leaves voice and dispatches it');
  await C.next(st(bob.id, null));
  assert.ok(w.seen((p) => p.t === 'VOICE_STATE_UPDATE' && p.d.user_id === bob.id && p.d.channel_id === null && p.guild_id === g.id).length >= 1);
  const C3 = await w.stream(carol);
  assert.ok(sameIds(C3.ready.d.voice_states.map((s) => s.user_id), [carol.id]), 'only carol is still in voice');

  // ---- configured ice servers ----
  app2 = createApp({ dbFile: ':memory:', dataDir: dir2, features: ['voice'], config: { voice: { iceServers: [{ urls: ['stun:stun.example.invalid'] }] } } });
  w2 = await world(app2);
  const u = await w2.reg('zed');
  r = await w2.call('GET', '/api/voice/config', { token: u.token });
  assert.deepEqual(r.body, { ice_servers: [{ urls: ['stun:stun.example.invalid'] }] }, 'config.iceServers is returned');

  console.log('voice check passed');
} finally {
  if (w2) await w2.closeStreams();
  if (w) await w.closeStreams();
  if (app2) app2.close();
  if (app) app.close();
  rmDir(dir); rmDir(dir2);
}
