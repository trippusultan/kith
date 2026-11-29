import test from 'node:test';
import assert from 'node:assert/strict';
import { VoiceMesh, levelOf } from '../../../client/features/voice.js';

class FakePC {
  constructor() { this.signalingState = 'stable'; this.calls = []; this.added = []; this.closed = false; this.remoteDescription = null; }
  addTrack() { this.calls.push('addTrack'); }
  async createOffer() { return { type: 'offer', sdp: 'offer-sdp' }; }
  async createAnswer() { return { type: 'answer', sdp: 'answer-sdp' }; }
  async setLocalDescription(d) {
    this.calls.push('local:' + d.type);
    this.signalingState = d.type === 'offer' ? 'have-local-offer' : 'stable';
  }
  async setRemoteDescription(d) {
    this.calls.push('remote:' + d.type);
    this.remoteDescription = d;
    this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable';
  }
  async addIceCandidate(c) { this.added.push(c); }
  close() { this.closed = true; }
}

function mesh(selfId) {
  const sent = []; const pcs = []; const gone = []; const streams = [];
  const m = new VoiceMesh({
    selfId, send: (to, signal) => sent.push([to, signal]),
    createPeerConnection: () => { const pc = new FakePC(); pcs.push(pc); return pc; },
    localStream: { getTracks: () => [{ kind: 'audio' }] },
    onRemoteStream: (id, s) => streams.push([id, s]), onPeerGone: (id) => gone.push(id),
  });
  return { m, sent, pcs, gone, streams };
}

test('joiner offers; remote answers; early candidates wait for the remote description', async () => {
  const a = mesh('5'); const b = mesh('9');
  await a.m.connect('9');
  assert.deepEqual(a.sent, [['9', { type: 'offer', sdp: 'offer-sdp' }]]);
  assert.deepEqual(a.pcs[0].calls, ['addTrack', 'local:offer']);
  await b.m.handle('5', { type: 'candidate', candidate: 'candidate:1' }); // unknown peer: ignored
  assert.equal(b.pcs.length, 0);
  await b.m.handle('5', a.sent[0][1]);
  assert.deepEqual(b.sent, [['5', { type: 'answer', sdp: 'answer-sdp' }]]);
  await a.m.handle('9', { type: 'candidate', candidate: 'candidate:2' }); // arrives before the answer
  assert.equal(a.pcs[0].added.length, 0);
  await a.m.handle('9', b.sent[0][1]);
  assert.deepEqual(a.pcs[0].added.map((c) => c.candidate), ['candidate:2']);
  await a.m.handle('9', { type: 'candidate', candidate: 'candidate:3' });
  assert.equal(a.pcs[0].added.length, 2);
});

test('glare: the higher id rolls back, the lower id ignores the incoming offer', async () => {
  const lo = mesh('5'); const hi = mesh('9');
  await lo.m.connect('9'); await hi.m.connect('5');
  await lo.m.handle('9', hi.sent[0][1]);
  assert.deepEqual(lo.pcs[0].calls, ['addTrack', 'local:offer'], 'impolite side keeps its offer');
  await hi.m.handle('5', lo.sent[0][1]);
  assert.deepEqual(hi.pcs[0].calls, ['addTrack', 'local:offer', 'local:rollback', 'remote:offer', 'local:answer']);
  assert.equal(hi.sent[1][1].type, 'answer');
  await lo.m.handle('9', hi.sent[1][1]);
  assert.ok(lo.pcs[0].calls.includes('remote:answer'));
});

test('ids compare numerically, not lexically', async () => {
  const m = mesh('10'); await m.m.connect('9');
  await m.m.handle('9', { type: 'offer', sdp: 'x' });
  assert.ok(m.pcs[0].calls.includes('local:rollback'), '10 is higher than 9');
});

test('peerLeft and closeAll close connections and report; late signals are ignored', async () => {
  const a = mesh('1');
  await a.m.connect('2'); await a.m.connect('3');
  a.m.peerLeft('2');
  assert.ok(a.pcs[0].closed); assert.deepEqual(a.gone, ['2']); assert.ok(!a.m.has('2'));
  await a.m.handle('2', { type: 'answer', sdp: 'x' });
  assert.equal(a.pcs.length, 2);
  a.m.closeAll();
  assert.ok(a.pcs[1].closed); assert.deepEqual(a.gone, ['2', '3']);
});

test('remote tracks and local ICE are forwarded; garbage signals do not throw', async () => {
  const a = mesh('1'); await a.m.connect('2');
  const pc = a.pcs[0];
  pc.ontrack({ streams: ['S'] }); assert.deepEqual(a.streams, [['2', 'S']]);
  pc.onicecandidate({ candidate: { candidate: 'c', sdpMid: '0', sdpMLineIndex: 0 } });
  assert.deepEqual(a.sent.at(-1), ['2', { type: 'candidate', candidate: 'c', sdpMid: '0', sdpMLineIndex: 0 }]);
  for (const bad of [null, 'x', 5, {}, { type: 'offer' }, { type: 'candidate' }]) await a.m.handle('2', bad);
  pc.connectionState = 'failed'; pc.onconnectionstatechange();
  assert.deepEqual(a.gone, ['2']);
});

test('levelOf measures loudness', () => {
  assert.equal(levelOf(new Uint8Array(64).fill(128)), 0);
  assert.ok(levelOf(Uint8Array.from({ length: 64 }, (_, i) => (i % 2 ? 255 : 0))) > 0.9);
  assert.equal(levelOf(null), 0);
});
