import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  VoiceMesh, isPolite, classifyStream, effectiveMuted, applyVoiceState, applyStageInstance, stageRoles, tileItems, tileLayout,
} from '../../../client/features/voice.js';
import { createApp } from '../../../server/index.js';
import { listen, sse } from '../../../verify/lib.mjs';

test('polite peer is the one with the larger id, compared numerically', () => {
  assert.equal(isPolite('10', '9'), true);
  assert.equal(isPolite('9', '10'), false);
  assert.equal(isPolite(12, 3), true);
  assert.equal(isPolite('5', '5'), false);
});

test('classifyStream: video without audio is a screen share', () => {
  const s = (a, v) => ({ getAudioTracks: () => new Array(a), getVideoTracks: () => new Array(v) });
  assert.equal(classifyStream(s(1, 0)), 'main');
  assert.equal(classifyStream(s(1, 1)), 'main');
  assert.equal(classifyStream(s(0, 1)), 'screen');
  assert.equal(classifyStream(null), 'main');
});

test('reducers: voice states, stage instances, effective mute', () => {
  const m = new Map();
  assert.equal(applyVoiceState(m, { user_id: 'a', channel_id: 'c1' }), undefined);
  assert.equal(applyVoiceState(m, { user_id: 'a', channel_id: 'c2' }).channel_id, 'c1');
  applyVoiceState(m, { user_id: 'a', channel_id: null });
  assert.equal(m.size, 0);
  assert.equal(applyVoiceState(m, { channel_id: 'x' }), undefined);
  const st = new Map();
  assert.equal(applyStageInstance(st, { channel_id: 'c', guild_id: 'g', topic: 'AMA' }), true);
  assert.equal(applyStageInstance(st, { channel_id: 'c', guild_id: 'g', topic: 'AMA' }), false);
  assert.equal(applyStageInstance(st, { channel_id: 'c', guild_id: 'g', topic: 'New' }), true);
  assert.equal(st.get('c').topic, 'New');
  assert.equal(applyStageInstance(st, { channel_id: 'c', guild_id: 'g', topic: null }), true);
  assert.equal(st.size, 0);
  assert.equal(applyStageInstance(st, { channel_id: 'c', topic: null }), false);
  assert.equal(applyStageInstance(st, null), false);
  assert.equal(effectiveMuted({ muted: false, suppress: true }), true);
  assert.equal(effectiveMuted({ muted: false, suppress: false }), false);
  assert.equal(effectiveMuted({ muted: true }), true);
});

test('stageRoles splits speakers and audience, raised hands first and oldest first', () => {
  const s = [
    { user_id: 'a', channel_id: 'c', suppress: true, request_to_speak_at: null },
    { user_id: 'b', channel_id: 'c', suppress: true, request_to_speak_at: '2026-01-01T00:00:02.000Z' },
    { user_id: 'c', channel_id: 'c', suppress: false, request_to_speak_at: null },
    { user_id: 'd', channel_id: 'c', suppress: true, request_to_speak_at: '2026-01-01T00:00:01.000Z' },
    { user_id: 'e', channel_id: 'other', suppress: true, request_to_speak_at: null },
  ];
  const r = stageRoles(s, 'c');
  assert.deepEqual(r.speakers.map((x) => x.user_id), ['c']);
  assert.deepEqual(r.audience.map((x) => x.user_id), ['d', 'b', 'a']);
});

test('tile items and layout: screens first and larger, focus first, columns by count', () => {
  const states = [{ user_id: 'a', video: true }, { user_id: 'b', video: true, streaming: true }, { user_id: 'c' }];
  const items = tileItems(states, { hasCamera: (id) => id === 'a' });
  assert.deepEqual(items.map((i) => [i.key, i.kind]), [['u:a', 'camera'], ['u:b', 'avatar'], ['s:b', 'screen'], ['u:c', 'avatar']]);
  const l = tileLayout(items);
  assert.deepEqual(l.order, ['s:b', 'u:a', 'u:b', 'u:c']);
  assert.equal(l.columns, 2); assert.equal(l.focus, null);
  const f = tileLayout(items, 'u:c');
  assert.deepEqual(f.order, ['u:c', 'u:a', 'u:b', 's:b']); assert.equal(f.focus, 'u:c');
  assert.equal(tileLayout(items, 'gone').focus, null, 'a focus that vanished is ignored');
  const n = (k) => tileLayout(Array.from({ length: k }, (_, i) => ({ key: 'k' + i, kind: 'avatar' }))).columns;
  assert.deepEqual([0, 1, 2, 4, 5, 9, 10].map(n), [1, 1, 2, 2, 3, 3, 4]);
  assert.deepEqual(tileLayout(null).order, []);
});

class PC {
  constructor() { this.signalingState = 'stable'; this.calls = []; this.senders = []; }
  addTrack(t) { const s = { track: t }; this.senders.push(s); this.calls.push('addTrack:' + t.kind); return s; }
  removeTrack(s) { this.calls.push('removeTrack:' + s.track.kind); }
  async createOffer() { return { type: 'offer', sdp: 'o' }; }
  async createAnswer() { return { type: 'answer', sdp: 'a' }; }
  async setLocalDescription(d) { this.calls.push('local:' + d.type); this.signalingState = d.type === 'offer' ? 'have-local-offer' : d.type === 'rollback' ? 'stable' : 'stable'; }
  async setRemoteDescription(d) { this.calls.push('remote:' + d.type); this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable'; }
  async addIceCandidate() {}
  close() {}
}
const mk = (selfId) => {
  const sent = []; const pcs = [];
  const m = new VoiceMesh({ selfId, send: (to, sig) => sent.push([to, sig]), createPeerConnection: () => { const pc = new PC(); pcs.push(pc); return pc; }, localStream: { getTracks: () => [{ kind: 'audio' }] } });
  return { m, sent, pcs };
};

test('adding a track renegotiates on negotiationneeded; removing it renegotiates again', async () => {
  const a = mk('1');
  await a.m.connect('2');
  await a.m.handle('2', { type: 'answer', sdp: 'x' });
  const cam = { kind: 'video' };
  a.m.addLocalTrack(cam, {});
  assert.deepEqual(a.pcs[0].calls.slice(-1), ['addTrack:video']);
  a.pcs[0].onnegotiationneeded();
  await a.m.peers.get('2').queue;
  assert.equal(a.sent.at(-1)[1].type, 'offer');
  assert.equal(a.pcs[0].signalingState, 'have-local-offer');
  a.pcs[0].onnegotiationneeded(); // fires again while the offer is in flight: no second offer
  await a.m.peers.get('2').queue;
  assert.equal(a.sent.filter(([, s]) => s.type === 'offer').length, 2);
  await a.m.handle('2', { type: 'answer', sdp: 'y' });
  a.m.removeLocalTrack(cam);
  assert.ok(a.pcs[0].calls.includes('removeTrack:video'));
  a.m.addLocalTrack(cam, {}); a.m.addLocalTrack(cam, {});
  assert.equal(a.pcs[0].calls.filter((c) => c === 'addTrack:video').length, 2, 'adding the same track twice sends it once');
});

test('a peer created later still gets the camera and screen tracks', async () => {
  const a = mk('1');
  a.m.addLocalTrack({ kind: 'video' }, {});
  await a.m.connect('7');
  assert.deepEqual(a.pcs[0].calls.slice(0, 2), ['addTrack:audio', 'addTrack:video']);
});

test('collision on renegotiation: impolite keeps its offer, polite rolls back and answers', async () => {
  const lo = mk('5'); const hi = mk('9');
  await lo.m.connect('9'); await hi.m.connect('5');
  await lo.m.handle('9', hi.sent[0][1]);
  assert.equal(lo.pcs[0].calls.includes('remote:offer'), false);
  await hi.m.handle('5', lo.sent[0][1]);
  assert.deepEqual(hi.pcs[0].calls.slice(-3), ['local:rollback', 'remote:offer', 'local:answer']);
});

test('remote tracks are reported with their track', async () => {
  const got = [];
  const m = new VoiceMesh({ selfId: '1', send() {}, createPeerConnection: () => new PC(), localStream: null, onRemoteStream: (...a) => got.push(a) });
  await m.connect('2');
  m.peers.get('2').pc.ontrack({ streams: ['S'], track: 'T' });
  assert.deepEqual(got, [['2', 'S', 'T']]);
});

test('stage over HTTP: invalid_state, topic validation, hand and the stage ending with its last participant', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-stage-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'voice'] });
  const base = await listen(app.server);
  const seen = []; app.bus.on('dispatch', (e) => seen.push(e));
  const voiceStates = []; app.bus.on('voice-state', (s) => voiceStates.push(s));
  const j = async (method, url, body, token) => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text(); return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const streams = [];
  try {
    const reg = async (u) => { const r = await j('POST', '/api/auth/register', { username: u, password: 'password-' + u }); return { token: r.body.token, id: r.body.user.id }; };
    const a = await reg('ann'); const b = await reg('ben');
    const g = (await j('POST', '/api/guilds', { name: 'G' }, a.token)).body;
    const inv = (await j('POST', `/api/guilds/${g.id}/invites`, {}, a.token)).body;
    await j('POST', `/api/invites/${inv.code}`, {}, b.token);
    const st = (await j('POST', `/api/guilds/${g.id}/channels`, { name: 'stage', type: 'stage' }, a.token)).body;
    assert.equal(st.type, 'stage');
    for (const u of [a, b]) streams.push(await sse(base + '/gateway?token=' + encodeURIComponent(u.token)));
    const op = (u, d) => j('POST', '/gateway/ops', { op: 4, d }, u.token);
    assert.equal((await op(a, { channel_id: st.id, video: 'yes' })).body.error, 'invalid_state');
    assert.equal((await op(a, { channel_id: st.id })).status, 204);
    assert.equal(voiceStates.at(-1).suppress, true);
    assert.equal((await op(b, { channel_id: st.id })).status, 204);
    const raise = (u, body) => j('PATCH', `/api/channels/${st.id}/voice-states/@me`, body, u.token);
    assert.equal((await raise(b, { request_to_speak: 'x' })).body.error, 'invalid_state');
    const hand = await raise(b, { request_to_speak: true });
    assert.equal(hand.status, 200); assert.ok(hand.body.request_to_speak_at);
    assert.equal((await raise(b, { suppress: false })).status, 403);
    assert.equal((await j('PATCH', `/api/channels/${st.id}/voice-states/${b.id}`, { suppress: false }, a.token)).body.request_to_speak_at, null);
    for (const topic of ['', 7]) assert.equal((await j('PUT', `/api/channels/${st.id}/stage`, { topic }, a.token)).body.error, 'invalid_topic');
    assert.equal((await j('PUT', `/api/channels/${st.id}/stage`, { topic: 'Hi' }, a.token)).status, 200);
    assert.equal((await op(a, { channel_id: null })).status, 204);
    assert.equal(seen.filter((e) => e.t === 'STAGE_INSTANCE_UPDATE' && e.d.topic === null).length, 0);
    assert.equal((await op(b, { channel_id: null })).status, 204);
    assert.equal(seen.filter((e) => e.t === 'STAGE_INSTANCE_UPDATE' && e.d.topic === null).length, 1, 'the last leaver ends the stage');
    assert.equal((await j('DELETE', `/api/channels/${st.id}/stage`, undefined, a.token)).status, 204);
  } finally { for (const s of streams) await s.close(); app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
