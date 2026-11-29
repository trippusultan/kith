import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VoiceMesh, DEFAULT_SETTINGS, normalizeSettings, loadSettings, saveSettings, clampVolume, volumeToGain, loadVolumes, saveVolume,
  audioConstraints, needsReacquire, deviceOptions, PTT_IDLE, pttReduce, micOpen, keyLabel, isEditableTarget,
} from '../../../client/features/voice.js';

const memStore = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, v), m }; };

test('settings: defaults, coercion and persistence per user', () => {
  assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings({ ptt: 'yes', pttKey: 'bad key!', inputId: 5, noiseSuppression: false }),
    { ...DEFAULT_SETTINGS, noiseSuppression: false });
  const st = memStore();
  assert.deepEqual(loadSettings(st, 'u1'), DEFAULT_SETTINGS);
  saveSettings(st, 'u1', { ...DEFAULT_SETTINGS, ptt: true, pttKey: 'KeyV', inputId: 'mic-1' });
  assert.equal(loadSettings(st, 'u1').pttKey, 'KeyV');
  assert.equal(loadSettings(st, 'u1').ptt, true);
  assert.deepEqual(loadSettings(st, 'u2'), DEFAULT_SETTINGS, 'another user is unaffected');
  st.setItem('parley.voice.settings.u3', '{not json'); assert.deepEqual(loadSettings(st, 'u3'), DEFAULT_SETTINGS);
  assert.deepEqual(loadSettings({ getItem() { throw new Error('blocked'); } }, 'u1'), DEFAULT_SETTINGS, 'unavailable storage');
  assert.equal(saveSettings({ setItem() { throw new Error('full'); } }, 'u1', {}), false);
});

test('volume: clamped to 0..200 percent and mapped to a gain', () => {
  assert.equal(clampVolume(250), 200); assert.equal(clampVolume(-5), 0); assert.equal(clampVolume('75.4'), 75);
  for (const bad of [NaN, 'x', null, undefined, '']) assert.equal(clampVolume(bad), 100);
  assert.equal(volumeToGain(0), 0); assert.equal(volumeToGain(100), 1); assert.equal(volumeToGain(200), 2); assert.equal(volumeToGain(150), 1.5);
});

test('volume: kept by participant id, 100 percent is not stored', () => {
  const st = memStore();
  let v = saveVolume(st, 'me', {}, 'a', 150);
  v = saveVolume(st, 'me', v, 'b', 0);
  assert.deepEqual(loadVolumes(st, 'me'), { a: 150, b: 0 });
  v = saveVolume(st, 'me', v, 'a', 100);
  assert.deepEqual(loadVolumes(st, 'me'), { b: 0 });
  assert.deepEqual(loadVolumes(st, 'other'), {});
  st.setItem('parley.voice.volumes.z', JSON.stringify({ a: 999, b: 'junk', c: 100 }));
  assert.deepEqual(loadVolumes(st, 'z'), { a: 200 });
});

test('constraints follow the settings; only capture-relevant changes need a new track', () => {
  assert.deepEqual(audioConstraints(DEFAULT_SETTINGS), { audio: { noiseSuppression: true, echoCancellation: true } });
  assert.deepEqual(audioConstraints({ inputId: 'm1', noiseSuppression: false, echoCancellation: false }),
    { audio: { noiseSuppression: false, echoCancellation: false, deviceId: { ideal: 'm1' } } });
  const base = DEFAULT_SETTINGS;
  assert.equal(needsReacquire(base, { ...base, inputId: 'x' }), true);
  assert.equal(needsReacquire(base, { ...base, noiseSuppression: false }), true);
  assert.equal(needsReacquire(base, { ...base, echoCancellation: false }), true);
  assert.equal(needsReacquire(base, { ...base, ptt: true, outputId: 's', pttKey: 'KeyV' }), false);
});

test('device options: default first, labels fall back, an unplugged saved device stays selectable', () => {
  const devs = [{ kind: 'audioinput', deviceId: 'default', label: 'Default' }, { kind: 'audioinput', deviceId: 'm1', label: 'USB mic' },
    { kind: 'audioinput', deviceId: 'm2', label: '' }, { kind: 'audiooutput', deviceId: 's1', label: 'Desk' }];
  assert.deepEqual(deviceOptions(devs, 'audioinput', ''), [
    { value: '', label: 'System default' }, { value: 'm1', label: 'USB mic' }, { value: 'm2', label: 'Microphone 2' }]);
  assert.deepEqual(deviceOptions(devs, 'audiooutput', 'gone').map((o) => o.value), ['', 's1', 'gone']);
  assert.deepEqual(deviceOptions(undefined, 'audioinput', ''), [{ value: '', label: 'System default' }]);
});

test('push to talk: held only while the key is down, only when enabled, cleared on blur or reconfig', () => {
  assert.equal(pttReduce(PTT_IDLE, { type: 'down', code: 'Backquote' }).held, false, 'off by default');
  const s = pttReduce(PTT_IDLE, { type: 'config', enabled: true, key: 'KeyV' });
  assert.deepEqual(s, { enabled: true, key: 'KeyV', held: false });
  assert.equal(pttReduce(s, { type: 'down', code: 'KeyB' }), s, 'other keys ignored');
  const down = pttReduce(s, { type: 'down', code: 'KeyV' });
  assert.equal(down.held, true);
  assert.equal(pttReduce(down, { type: 'down', code: 'KeyV' }), down, 'repeat is a no-op');
  assert.equal(pttReduce(down, { type: 'up', code: 'KeyB' }), down);
  assert.equal(pttReduce(down, { type: 'up', code: 'KeyV' }).held, false);
  assert.equal(pttReduce(down, { type: 'blur' }).held, false);
  assert.equal(pttReduce(down, { type: 'config', enabled: false }).held, false);
  assert.equal(pttReduce(s, { type: 'nonsense' }), s); assert.equal(pttReduce(s, null), s);
});

test('mic gating: muted wins, otherwise push-to-talk decides', () => {
  const on = { enabled: true, key: 'KeyV', held: true }; const idle = { ...on, held: false };
  assert.equal(micOpen({ muted: false, ptt: PTT_IDLE }), true);
  assert.equal(micOpen({ muted: true, ptt: PTT_IDLE }), false);
  assert.equal(micOpen({ muted: false, ptt: idle }), false);
  assert.equal(micOpen({ muted: false, ptt: on }), true);
  assert.equal(micOpen({ muted: true, ptt: on }), false);
});

test('key labels and editable targets', () => {
  assert.equal(keyLabel('KeyV'), 'V'); assert.equal(keyLabel('Digit4'), '4'); assert.equal(keyLabel('Backquote'), '`');
  assert.equal(keyLabel('ShiftLeft'), 'ShiftLeft');
  assert.equal(isEditableTarget({ tagName: 'TEXTAREA' }), true); assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: 'BUTTON' }), false); assert.equal(isEditableTarget(null), false);
});

class Track { constructor(kind = 'audio') { this.kind = kind; this.stopped = false; } stop() { this.stopped = true; } }
class Stream {
  constructor(tracks) { this.tracks = [...tracks]; }
  getTracks() { return [...this.tracks]; }
  getAudioTracks() { return this.tracks.filter((t) => t.kind === 'audio'); }
  addTrack(t) { this.tracks.push(t); }
  removeTrack(t) { this.tracks = this.tracks.filter((x) => x !== t); }
}
class PC {
  constructor() { this.signalingState = 'stable'; this.negotiations = 0; this.senders = []; this.closed = false; }
  addTrack(track) { const s = { track, replaced: [], async replaceTrack(t) { this.replaced.push(t); this.track = t; } }; this.senders.push(s); return s; }
  getSenders() { return this.senders; }
  async createOffer() { this.negotiations++; return { type: 'offer', sdp: 'o' }; }
  async setLocalDescription() {}
  close() { this.closed = true; }
}
const meshOf = (stream, pcs) => new VoiceMesh({ selfId: '1', send() {}, createPeerConnection: () => { const p = new PC(); pcs.push(p); return p; }, localStream: stream });

test('replaceLocalTrack swaps the sender on every peer without renegotiating and stops the old track', async () => {
  const old = new Track(); const stream = new Stream([old]); const pcs = [];
  const m = meshOf(stream, pcs);
  await m.connect('2'); await m.connect('3');
  const offersBefore = pcs.map((p) => p.negotiations);
  const fresh = new Track();
  await m.replaceLocalTrack(fresh);
  assert.deepEqual(pcs.map((p) => p.senders[0].replaced), [[fresh], [fresh]]);
  assert.deepEqual(pcs.map((p) => p.negotiations), offersBefore, 'no renegotiation');
  assert.equal(old.stopped, true); assert.equal(fresh.stopped, false);
  assert.deepEqual(stream.getAudioTracks(), [fresh], 'later peers get the new track');
  await m.connect('4');
  assert.equal(pcs[2].senders[0].track, fresh);
});

test('replaceLocalTrack tolerates a failing sender and still stops the old track', async () => {
  const old = new Track(); const stream = new Stream([old]); const pcs = [];
  const m = meshOf(stream, pcs);
  await m.connect('2'); await m.connect('3');
  pcs[0].senders[0].replaceTrack = async () => { throw new Error('closing'); };
  const fresh = new Track();
  await m.replaceLocalTrack(fresh);
  assert.equal(pcs[1].senders[0].track, fresh); assert.equal(old.stopped, true);
  await m.replaceLocalTrack(fresh); // same track again: nothing stopped by mistake
  assert.equal(fresh.stopped, false);
});
