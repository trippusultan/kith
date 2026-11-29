// Voice channels (FEATURES.md 3.2): WebRTC mesh signalled through gateway ops 4 and 5.
// VoiceMesh and levelOf are DOM-free so they can be tested in Node with fake RTCPeerConnection objects.

const idGreater = (a, b) => (a.length !== b.length ? a.length > b.length : a > b);

/** Perfect negotiation (3.16.5): in a collision the peer with the larger user id is polite and yields. Ids are decimal strings. */
export const isPolite = (selfId, otherId) => idGreater(String(selfId), String(otherId));

/** Root-mean-square level (0..1) of time-domain bytes from AnalyserNode.getByteTimeDomainData. */
export function levelOf(bytes) {
  if (!bytes || !bytes.length) return 0;
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) { const v = (bytes[i] - 128) / 128; sum += v * v; }
  return Math.sqrt(sum / bytes.length);
}

/**
 * Peer manager: one RTCPeerConnection per other participant.
 * The joiner calls connect(id) for everyone already present; everyone else answers incoming offers.
 * Simultaneous offers (glare) are settled by id: the higher id is "polite" and rolls its own offer back.
 * Adding or removing a track later (camera, screen share) renegotiates through `negotiationneeded`; every offer, first or later,
 * goes through the per-peer queue, so a remote offer can never interleave with the creation of ours.
 */
export class VoiceMesh {
  constructor({ selfId, send, createPeerConnection, localStream, onRemoteStream, onPeerGone }) {
    this.selfId = String(selfId);
    this.send = send; // (toUserId, signal) => void
    this.createPeerConnection = createPeerConnection;
    this.localStream = localStream;
    this.onRemoteStream = onRemoteStream || (() => {});
    this.onPeerGone = onPeerGone || (() => {});
    this.peers = new Map();
    this.extras = []; // [{ track, stream }] sent to every peer on top of localStream (camera, screen share)
  }

  has(id) { return this.peers.has(String(id)); }

  _peer(id) {
    let p = this.peers.get(id);
    if (p) return p;
    const pc = this.createPeerConnection();
    p = { id, pc, sender: null, senders: new Map(), queue: Promise.resolve(), pending: [], remoteSet: false, closed: false };
    this.peers.set(id, p);
    for (const track of this.localStream?.getTracks?.() ?? []) { const sender = pc.addTrack(track, this.localStream); if (sender && track.kind === 'audio') p.sender = sender; }
    for (const x of this.extras) this._attach(p, x.track, x.stream);
    pc.onnegotiationneeded = () => { this._run(p, () => this._renegotiate(p)); };
    pc.onicecandidate = (e) => {
      const c = e && e.candidate;
      if (c && !p.closed) this.send(id, { type: 'candidate', candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null });
    };
    pc.ontrack = (e) => { const stream = e && e.streams && e.streams[0]; if (stream && !p.closed) this.onRemoteStream(id, stream, e.track); };
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed' && this.peers.get(id) === p) this.peerLeft(id); };
    return p;
  }

  _attach(p, track, stream) {
    try {
      // Reuse a slot of the same kind that nothing is sent on (left by a camera or share turned off, or opened by the
      // other side), so the offer does not grow with every camera or screen share turned on and off.
      const used = new Set([p.sender, ...p.senders.values()]);
      const free = typeof p.pc.getTransceivers === 'function'
        ? p.pc.getTransceivers().find((t) => !t.stopped && t.currentDirection !== 'stopped' && t.receiver?.track?.kind === track.kind && t.sender && !t.sender.track && !used.has(t.sender))
        : null;
      if (free && typeof free.sender.setStreams === 'function') {
        const { sender } = free;
        p.senders.set(track, sender);
        sender.setStreams(stream); // the other side files the track under this stream (camera with the microphone, or a screen)
        free.direction = 'sendrecv'; // still able to receive, should the other side send on this slot too
        sender.replaceTrack(track).then(() => {
          // turned off before the swap landed (and not turned on again onto this slot meanwhile): free the slot again
          if (![...p.senders.values()].includes(sender)) sender.replaceTrack(null).catch(() => {});
        }, () => {
          if (p.senders.get(track) !== sender || p.closed) return;
          p.senders.delete(track); // the swap failed: send it on a slot of its own instead
          try { free.direction = 'recvonly'; this._addNew(p, track, stream); } catch { /* closing peer */ }
        });
        return;
      }
      this._addNew(p, track, stream);
    } catch { /* closing peer */ }
  }

  _addNew(p, track, stream) {
    const sender = p.pc.addTrack(track, stream);
    if (sender) p.senders.set(track, sender);
  }

  /** Send `track` (grouped under `stream`) to every current and future peer; the browser then asks to renegotiate. */
  addLocalTrack(track, stream) {
    if (this.extras.some((x) => x.track === track)) return;
    this.extras.push({ track, stream });
    for (const p of this.peers.values()) this._attach(p, track, stream);
  }

  /** Stop sending `track` to everyone (the caller stops the track itself). */
  removeLocalTrack(track) {
    this.extras = this.extras.filter((x) => x.track !== track);
    for (const p of this.peers.values()) {
      const sender = p.senders.get(track);
      p.senders.delete(track);
      if (sender) { try { p.pc.removeTrack(sender); } catch { /* closing peer */ } }
    }
  }

  // negotiationneeded: offer only from a settled connection; if a negotiation is in flight the event fires again when it ends.
  async _renegotiate(p) {
    const { pc } = p;
    if (pc.signalingState !== 'stable') return;
    const offer = await pc.createOffer();
    if (pc.signalingState !== 'stable') return;
    await pc.setLocalDescription(offer);
    this.send(p.id, { type: 'offer', sdp: offer.sdp });
  }

  _run(p, fn) {
    p.queue = p.queue.then(() => (p.closed ? undefined : fn())).catch(() => {}); // a bad signal must not wedge the peer
    return p.queue;
  }

  /** Offer to a participant who was already in the channel when we joined. */
  connect(userId) {
    const id = String(userId);
    if (id === this.selfId) return Promise.resolve();
    const p = this._peer(id);
    return this._run(p, async () => {
      const offer = await p.pc.createOffer();
      await p.pc.setLocalDescription(offer);
      this.send(id, { type: 'offer', sdp: offer.sdp });
    });
  }

  /** Handle a VOICE_SIGNAL from another participant. */
  handle(fromUserId, signal) {
    const id = String(fromUserId);
    if (id === this.selfId || !signal || typeof signal !== 'object') return Promise.resolve();
    if (signal.type === 'offer') {
      if (typeof signal.sdp !== 'string') return Promise.resolve();
      const p = this._peer(id);
      return this._run(p, async () => {
        const { pc } = p;
        if (pc.signalingState === 'have-local-offer') {
          if (!isPolite(this.selfId, id)) return; // impolite: keep our offer, they roll back
          await pc.setLocalDescription({ type: 'rollback' });
        }
        await pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
        await this._remoteReady(p);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.send(id, { type: 'answer', sdp: answer.sdp });
      });
    }
    const p = this.peers.get(id);
    if (!p) return Promise.resolve(); // answers and candidates only matter for peers we know
    if (signal.type === 'answer') {
      return this._run(p, async () => {
        if (p.pc.signalingState !== 'have-local-offer' || typeof signal.sdp !== 'string') return;
        await p.pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
        await this._remoteReady(p);
      });
    }
    if (signal.type === 'candidate' && typeof signal.candidate === 'string') {
      const init = { candidate: signal.candidate, sdpMid: signal.sdpMid ?? null, sdpMLineIndex: signal.sdpMLineIndex ?? null };
      return this._run(p, async () => {
        if (!p.remoteSet) { p.pending.push(init); return; }
        await p.pc.addIceCandidate(init);
      });
    }
    return Promise.resolve();
  }

  async _remoteReady(p) {
    p.remoteSet = true;
    const early = p.pending.splice(0);
    for (const init of early) { try { await p.pc.addIceCandidate(init); } catch { /* stale candidate */ } }
  }

  peerLeft(userId) {
    const id = String(userId);
    const p = this.peers.get(id);
    if (!p) return;
    this.peers.delete(id);
    p.closed = true;
    p.pc.onicecandidate = p.pc.ontrack = p.pc.onconnectionstatechange = p.pc.onnegotiationneeded = null;
    try { p.pc.close(); } catch { /* already closed */ }
    this.onPeerGone(id);
  }

  /**
   * Swap the outgoing microphone track on every peer without renegotiating (RTCRtpSender.replaceTrack),
   * then stop the old track(s). The shared local stream is updated first so peers created meanwhile use the new track.
   */
  async replaceLocalTrack(track) {
    const ls = this.localStream;
    const old = (ls?.getTracks?.() ?? []).filter((t) => t.kind === 'audio' && t !== track);
    for (const t of old) ls.removeTrack?.(t);
    if (!(ls?.getTracks?.() ?? []).includes(track)) ls?.addTrack?.(track);
    await Promise.all([...this.peers.values()].map(async (p) => {
      try {
        const sender = p.sender || p.pc.getSenders?.().find((x) => x.track?.kind === 'audio');
        if (sender) await sender.replaceTrack(track);
      } catch { /* a closing peer: nothing to swap */ }
    }));
    for (const t of old) { try { t.stop(); } catch { /* already stopped */ } }
  }

  closeAll() { for (const id of [...this.peers.keys()]) this.peerLeft(id); }
}

/* ---------- pure video, screen share and stage logic (FEATURES.md 3.16.5) ---------- */

/** A remote stream with video and no audio is a screen share; the microphone stream (which also carries the camera) has audio. */
export function classifyStream(stream) {
  const audio = stream?.getAudioTracks?.().length ?? 0;
  const video = stream?.getVideoTracks?.().length ?? 0;
  return video > 0 && audio === 0 ? 'screen' : 'main';
}

/** Muting that nobody can undo from their side: the audience of a stage is always muted. */
export const effectiveMuted = ({ muted, suppress }) => !!muted || !!suppress;

/** Store a voice state (a leave deletes it). Returns the previous state, or undefined. */
export function applyVoiceState(map, s) {
  if (!s || typeof s.user_id !== 'string') return undefined;
  const prev = map.get(s.user_id);
  if (s.channel_id) map.set(s.user_id, s); else map.delete(s.user_id);
  return prev;
}

/** Store or end a stage instance from STAGE_INSTANCE_UPDATE data. Returns true when something changed. */
export function applyStageInstance(map, d) {
  if (!d || typeof d.channel_id !== 'string') return false;
  if (typeof d.topic === 'string' && d.topic) {
    const old = map.get(d.channel_id);
    if (old && old.topic === d.topic) return false;
    map.set(d.channel_id, { channel_id: d.channel_id, guild_id: d.guild_id, topic: d.topic });
    return true;
  }
  return map.delete(d.channel_id);
}

/** Speakers and audience of a stage; raised hands come first in the audience, oldest request first. */
export function stageRoles(states, channelId) {
  const here = [...states].filter((s) => s && s.channel_id === channelId);
  const hand = (s) => s.request_to_speak_at || '';
  const audience = here.filter((s) => s.suppress).sort((a, b) => (hand(a) && !hand(b) ? -1 : !hand(a) && hand(b) ? 1 : hand(a) < hand(b) ? -1 : hand(a) > hand(b) ? 1 : 0));
  return { speakers: here.filter((s) => !s.suppress), audience };
}

/** Tiles for a set of voice states: one per person (camera video when it has arrived, else an avatar) plus one per screen share. */
export function tileItems(states, { hasCamera = () => false } = {}) {
  const out = [];
  for (const s of states) {
    out.push({ key: `u:${s.user_id}`, kind: s.video && hasCamera(s.user_id) ? 'camera' : 'avatar', user_id: s.user_id });
    if (s.streaming) out.push({ key: `s:${s.user_id}`, kind: 'screen', user_id: s.user_id });
  }
  return out;
}

/** Order and column count for a tile grid: a focused tile first, otherwise screen shares first (they are drawn larger). */
export function tileLayout(items, focusKey = null) {
  const list = Array.isArray(items) ? items : [];
  const focus = focusKey != null && list.some((i) => i.key === focusKey) ? focusKey : null;
  let order;
  if (focus) order = [focus, ...list.filter((i) => i.key !== focus).map((i) => i.key)];
  else order = [...list.filter((i) => i.kind === 'screen'), ...list.filter((i) => i.kind !== 'screen')].map((i) => i.key);
  const n = order.length;
  const columns = focus ? Math.max(1, Math.min(4, n - 1)) : n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
  return { order, columns, focus };
}

/* ---------- pure voice-extras logic (FEATURES.md 3.15.11) ---------- */

export const DEFAULT_SETTINGS = Object.freeze({ inputId: '', outputId: '', noiseSuppression: true, echoCancellation: true, ptt: false, pttKey: 'Backquote' });
export const MAX_VOLUME = 200;

const settingsKey = (userId) => `parley.voice.settings.${userId}`;
const volumesKey = (userId) => `parley.voice.volumes.${userId}`;
const readJson = (storage, key) => { try { const v = JSON.parse(storage?.getItem(key) ?? 'null'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; } };
const write = (storage, key, value) => { try { storage?.setItem(key, JSON.stringify(value)); return true; } catch { return false; } };

/** Coerce anything into a complete, valid settings object (bad fields fall back to the defaults). */
export function normalizeSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const id = (v) => (typeof v === 'string' && v.length <= 512 ? v : '');
  const bool = (v, d) => (typeof v === 'boolean' ? v : d);
  return {
    inputId: id(r.inputId), outputId: id(r.outputId),
    noiseSuppression: bool(r.noiseSuppression, DEFAULT_SETTINGS.noiseSuppression),
    echoCancellation: bool(r.echoCancellation, DEFAULT_SETTINGS.echoCancellation),
    ptt: bool(r.ptt, false),
    pttKey: typeof r.pttKey === 'string' && /^[A-Za-z0-9]{1,24}$/.test(r.pttKey) ? r.pttKey : DEFAULT_SETTINGS.pttKey,
  };
}
export const loadSettings = (storage, userId) => normalizeSettings(readJson(storage, settingsKey(userId)));
export const saveSettings = (storage, userId, settings) => write(storage, settingsKey(userId), normalizeSettings(settings));

/** Percent (0..200) from anything; non-numbers mean 100. */
export function clampVolume(v) {
  const n = v == null || (typeof v === 'string' && v.trim() === '') ? NaN : Number(v);
  return Number.isFinite(n) ? Math.min(MAX_VOLUME, Math.max(0, Math.round(n))) : 100;
}
/** Linear Web Audio gain for a percentage. */
export const volumeToGain = (pct) => clampVolume(pct) / 100;

export function loadVolumes(storage, userId) {
  const out = {};
  for (const [id, v] of Object.entries(readJson(storage, volumesKey(userId)))) { const p = clampVolume(v); if (p !== 100) out[id] = p; }
  return out;
}
/** Store one participant's volume (100 % is the default and is not stored). Returns the new volumes object. */
export function saveVolume(storage, userId, volumes, targetId, pct) {
  const next = { ...volumes };
  const p = clampVolume(pct);
  if (p === 100) delete next[targetId]; else next[targetId] = p;
  write(storage, volumesKey(userId), next);
  return next;
}

/** getUserMedia constraints for the settings. A saved device is requested with `ideal`, so an unplugged one falls back to the default. */
export function audioConstraints(settings) {
  const s = normalizeSettings(settings);
  const audio = { noiseSuppression: s.noiseSuppression, echoCancellation: s.echoCancellation };
  if (s.inputId) audio.deviceId = { ideal: s.inputId };
  return { audio };
}
/** True when going from `a` to `b` needs a new microphone track. */
export const needsReacquire = (a, b) => {
  const x = normalizeSettings(a); const y = normalizeSettings(b);
  return x.inputId !== y.inputId || x.noiseSuppression !== y.noiseSuppression || x.echoCancellation !== y.echoCancellation;
};

/** <option> data for a device select: the default, every device of `kind`, and the saved one if it is unplugged. */
export function deviceOptions(devices, kind, current) {
  const list = (Array.isArray(devices) ? devices : []).filter((d) => d && d.kind === kind && d.deviceId && d.deviceId !== 'default');
  const label = kind === 'audioinput' ? 'Microphone' : 'Speaker';
  const opts = [{ value: '', label: 'System default' }];
  list.forEach((d, i) => opts.push({ value: d.deviceId, label: d.label || `${label} ${i + 1}` }));
  if (current && !list.some((d) => d.deviceId === current)) opts.push({ value: current, label: 'Saved device (not connected)' });
  return opts;
}

/** Push-to-talk state machine. state = { enabled, key, held }; events: down/up (code), blur, config ({ enabled, key }). Returns the same object when nothing changed. */
export const PTT_IDLE = Object.freeze({ enabled: false, key: DEFAULT_SETTINGS.pttKey, held: false });
export function pttReduce(state, ev) {
  switch (ev?.type) {
    case 'config': return { enabled: !!ev.enabled, key: ev.key || state.key, held: false };
    case 'down': return state.enabled && ev.code === state.key && !state.held ? { ...state, held: true } : state;
    case 'up': return ev.code === state.key && state.held ? { ...state, held: false } : state;
    case 'blur': return state.held ? { ...state, held: false } : state;
    default: return state;
  }
}
/** Whether the microphone track should carry sound. Muting (or deafening) always wins over push-to-talk. */
export const micOpen = ({ muted, ptt }) => !muted && (!ptt.enabled || ptt.held);
const KEY_NAMES = { Backquote: '`', Space: 'Space', Minus: '-', Equal: '=', Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']' };
/** Short on-screen name for a KeyboardEvent.code. */
export function keyLabel(code) {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  return KEY_NAMES[code] || String(code);
}
/** Keystrokes aimed at text fields must not trigger push-to-talk. */
export const isEditableTarget = (t) => !!t && (t.isContentEditable === true || ['INPUT', 'TEXTAREA', 'SELECT'].includes(String(t.tagName).toUpperCase()));

const SPEAKING_LEVEL = 0.03;

export function install(app) {
  app.loadStyle('features/voice.css');
  const { h } = app;
  const me = () => app.state.me?.id;

  const states = new Map(); // user id -> voice state
  const speaking = new Set(); // user ids currently above the speaking level
  const stageInstances = new Map(); // stage channel id -> { channel_id, guild_id, topic }
  const views = new Set(); // open voice/stage channel views: { channelId, update }
  let paintQueued = false;
  let session = null; // { channelId, guildId, stream, mesh, started, muted, deafened, audios, analysers, ctx, timer }
  let joining = false;
  let bar = null;
  let sendChain = Promise.resolve();
  const hiddenAudio = h('div', { hidden: true, 'aria-hidden': 'true' });
  document.body.append(hiddenAudio);

  /* ---------- preferences (3.15.11): device choice, processing, push-to-talk, per-participant volume ---------- */

  const store = {
    getItem: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    setItem: (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
  };
  let settings = { ...DEFAULT_SETTINGS };
  let volumes = {}; // participant user id -> percent (only non-default values)
  let ptt = PTT_IDLE;
  let barSync = () => {};
  const loadPrefs = () => {
    if (me() == null) return;
    settings = loadSettings(store, me());
    volumes = loadVolumes(store, me());
    ptt = pttReduce(PTT_IDLE, { type: 'config', enabled: settings.ptt, key: settings.pttKey });
  };
  const resetPrefs = () => { settings = { ...DEFAULT_SETTINGS }; volumes = {}; ptt = PTT_IDLE; };
  const volumeOf = (userId) => volumes[userId] ?? 100;

  /* ---------- channel list ---------- */

  const dmUserOf = (userId) => {
    if (userId === app.state.me?.id) return app.state.me;
    const ch = app.state.channels.get(session?.channelId ?? app.state.channelId);
    return ch?.type === 'dm' ? ch.recipients?.find?.((r) => r.id === userId) : undefined;
  };
  const userOf = (guildId, userId) => (guildId == null ? dmUserOf(userId) : app.state.guilds.get(guildId)?.members?.find((m) => m.user.id === userId)?.user);
  const nameOf = (guildId, userId) => {
    const u = userOf(guildId, userId);
    if (!u) return 'Unknown member';
    try { return app.displayName(u, guildId == null ? {} : { guild: app.state.guilds.get(guildId) }) || u.username; } catch { return u.username; }
  };

  const participants = (channelId) => [...states.values()].filter((s) => s.channel_id === channelId);
  const statuses = new Map(); // voice channel id -> what's happening there (FEATURES.md 3.18.3)
  const canSetStatus = (channel, guild) => channel?.type === 'voice' && !!guild
    && (states.get(me())?.channel_id === channel.id || (participants(channel.id).length > 0 && app.can('manage_channels', guild)));
  const editStatus = (channel) => app.dialog({
    kicker: 'voice · ' + channel.name, tile: 'edit', title: 'Channel status', submitLabel: 'Save',
    text: 'A line under the channel saying what is going on. It clears when everyone leaves.',
    fields: [{ name: 'status', label: 'Status', value: statuses.get(channel.id) ?? '', maxlength: 100, hint: 'Leave it empty to clear it.' }],
    onSubmit: async ({ status }) => { await app.request('PUT', `/api/channels/${encodeURIComponent(channel.id)}/voice-status`, { status: status ?? '' }); },
  });

  function renderVoiceChannel(channel, ctx = {}) {
    const here = session?.channelId === channel.id;
    const list = participants(channel.id);
    const kind = channel.type === 'stage' ? 'stage' : 'voice';
    return h('div', { class: 'voice-chan' + (here ? ' in-voice' : '') },
      h('button', {
        class: 'chan voice-join' + (ctx.active ? ' active' : ''), type: 'button', title: here ? 'Connected' : `Join ${kind} channel`, 'aria-current': ctx.active ? 'page' : null,
        'aria-label': `${channel.name}, ${kind} channel${here ? ', connected' : ''}${list.length ? `, ${list.length} in channel` : ''}`,
        onclick: () => { if (!here) joinChannel(channel); ctx.select?.(); }, // joining also opens the channel's view
      }, app.icon(channel.type === 'stage' ? 'stage' : 'speaker'), h('span', { class: 'chan-name' }, channel.name)),
      statuses.has(channel.id) && h('p', { class: 'voice-topic', title: statuses.get(channel.id) }, statuses.get(channel.id)),
      list.length > 0 && h('ul', { class: 'voice-members', 'aria-label': `In ${channel.name}` },
        list.map((s) => {
          const user = userOf(channel.guild_id, s.user_id);
          const other = s.user_id !== me();
          const li = h('li', { class: 'voice-member' + (speaking.has(s.user_id) ? ' speaking' : ''), 'data-voice-user': s.user_id },
            h('span', { class: 'voice-ring' }, user ? app.avatar(user, 'voice-avatar') : null),
            h('span', { class: 'voice-name' }, nameOf(channel.guild_id, s.user_id)),
            other && volumeOf(s.user_id) !== 100 && h('span', { class: 'voice-flag' }, `${volumeOf(s.user_id)}%`),
            s.request_to_speak_at && h('span', { class: 'voice-flag' }, 'hand raised'),
            s.streaming && h('span', { class: 'voice-flag' }, 'sharing'),
            s.video && h('span', { class: 'voice-flag' }, 'video'),
            (s.deafened || s.muted) && !s.suppress && h('span', { class: 'voice-flag' }, s.deafened ? 'deafened' : 'muted'));
          if (other) {
            li.tabIndex = 0;
            li.setAttribute('aria-haspopup', 'menu');
            li.setAttribute('title', 'Right-click or press Enter for volume');
            li.addEventListener('contextmenu', (e) => { e.preventDefault(); app.menu({ x: e.clientX, y: e.clientY }, volumeMenu(channel.guild_id, s.user_id)); });
            li.addEventListener('keydown', (e) => {
              if (e.key === 'Enter' || e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) { e.preventDefault(); app.menu(li, volumeMenu(channel.guild_id, s.user_id)); }
            });
          }
          return li;
        })));
  }

  /* ---------- calls in DMs (FEATURES.md 3.18.4) ---------- */
  const calls = new Map(); // dm channel id -> Set of user ids being rung; present while the call is on
  const titleOf = (channel) => { try { return app.channelTitle(channel) || 'Direct message'; } catch { return 'Direct message'; } };
  const personIn = (channel, userId) => {
    const u = channel?.recipients?.find?.((r) => r.id === userId);
    if (!u) return 'Someone';
    try { return app.displayName(u, { channel }) || u.username; } catch { return u.username; }
  };
  const applyCall = (d) => {
    if (!d || typeof d.channel_id !== 'string') return;
    if (d.active) calls.set(d.channel_id, new Set(Array.isArray(d.ringing) ? d.ringing : [])); else calls.delete(d.channel_id);
  };
  const callOf = (channelId) => participants(channelId);

  app.addIcon('phone', 'M6.5 3.5l3 3-2 2.5a12 12 0 0 0 7.5 7.5l2.5-2 3 3-2 3C11 20 4 13 3.5 5.5z');
  app.addHeaderAction({
    id: 'call', icon: 'phone', label: 'Call',
    when: (channel) => channel?.type === 'dm' && session?.channelId !== channel.id,
    run: (channel) => joinChannel(channel),
  });
  app.addHeaderDecorator((channel, guild, header) => {
    if (channel?.type !== 'dm' || !calls.has(channel.id)) return;
    const people = callOf(channel.id);
    const mine = session?.channelId === channel.id;
    const names = people.map((p) => (p.user_id === me() ? 'you' : personIn(channel, p.user_id)));
    header.append(h('span', { class: 'call-chip' + (mine ? ' on' : ''), role: 'status' },
      app.icon('phone'), h('span', null, names.length ? 'In call: ' + names.join(', ') : 'Calling'),
      !mine && h('button', { class: 'btn call-chip-join', type: 'button', onclick: () => joinChannel(channel) }, 'Join')));
  });

  // The ring card shows for any call ringing you that you are not in, wherever you are in the app.
  let ringCard = null; let ringFor = null; let ringTone = null;
  const tone = {
    start() {
      if (this.timer) return;
      const beep = () => {
        try {
          this.ctx ??= new AudioContext();
          if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
          const t = this.ctx.currentTime;
          for (const [at, hz] of [[0, 660], [0.18, 880]]) {
            const o = this.ctx.createOscillator(); const g = this.ctx.createGain();
            o.frequency.value = hz; g.gain.setValueAtTime(0.0001, t + at); g.gain.exponentialRampToValueAtTime(0.08, t + at + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.16);
            o.connect(g).connect(this.ctx.destination); o.start(t + at); o.stop(t + at + 0.18);
          }
        } catch { /* no audio: the card still shows */ }
      };
      beep();
      this.timer = setInterval(beep, 2200);
    },
    stop() { clearInterval(this.timer); this.timer = null; },
  };
  ringTone = tone;
  const decline = (channelId) => app.request('POST', `/api/channels/${encodeURIComponent(channelId)}/call/decline`).catch(() => {});
  function syncRing() {
    let target = null;
    for (const [id, ringing] of calls) if (ringing.has(me()) && session?.channelId !== id) { target = id; break; }
    if (target === ringFor) return;
    ringFor = target;
    ringCard?.remove(); ringCard = null;
    if (!target) { ringTone.stop(); return; }
    const channel = app.state.channels.get(target);
    const callers = callOf(target).map((p) => personIn(channel, p.user_id));
    const who = channel && (channel.recipients?.length ?? 0) > 2 ? titleOf(channel) : (callers[0] ?? titleOf(channel));
    ringCard = h('div', { class: 'call-ring', role: 'alertdialog', 'aria-label': 'Incoming call' },
      h('span', { class: 'call-ring-icon' }, app.icon('phone')),
      h('div', { class: 'call-ring-text' }, h('strong', null, who), h('span', null, (channel?.recipients?.length ?? 0) > 2 ? 'Group call' : 'is calling you')),
      h('div', { class: 'call-ring-actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => { calls.get(target)?.delete(me()); syncRing(); decline(target); } }, 'Decline'),
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => { if (channel) { app.selectChannel(target); joinChannel(channel); } } }, 'Join')));
    document.body.append(ringCard);
    ringTone.start();
  }
  const callsChanged = () => { syncRing(); try { app.rerender('header'); } catch { /* shell not ready */ } };

  app.addChannelRenderer('voice', renderVoiceChannel);
  app.addChannelMenuItem({ id: 'voice-status', label: 'Set channel status', when: (c, g) => canSetStatus(c, g), run: (c) => editStatus(c) });
  app.addChannelRenderer('stage', renderVoiceChannel);
  app.provide('channelTypes', () => ['text', 'voice']);
  app.addIcon('stage', 'M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM6 11a6 6 0 0 0 12 0M12 17v4M9 21h6');
  app.addIcon('camera', 'M3 7h11v10H3zM14 11l7-4v10l-7-4');
  app.addIcon('screen', 'M3 5h18v11H3zM8 20h8M12 16v4');
  app.addChannelType({ type: 'stage', label: 'Stage', icon: 'stage' });
  app.provide('voiceState', () => (session ? { channel_id: session.channelId, guild_id: session.guildId, muted: effectiveMuted({ muted: session.muted, suppress: mySuppress() }), deafened: session.deafened } : null));

  const refresh = () => { try { app.rerender('side'); } catch { /* shell not ready */ } };

  /* ---------- signalling out ---------- */

  const sendOp = (op, d) => {
    const run = () => app.request('POST', '/gateway/ops', { op, d }); // app.request wraps the body itself
    const next = sendChain.then(run, run); // strictly in order: offers must reach the peer before its candidates
    sendChain = next.catch(() => {});
    return next;
  };
  const mySuppress = () => !!session && states.get(me())?.suppress === true;
  const reportState = () => {
    if (!session) return;
    sendOp(4, {
      channel_id: session.channelId, muted: effectiveMuted({ muted: session.muted, suppress: mySuppress() }), deafened: session.deafened,
      video: !!session.cam, streaming: !!session.screen,
    }).catch(() => {});
  };

  /* ---------- audio plumbing ---------- */

  function watchLevel(userId, stream) {
    const ctx = session?.ctx;
    if (!ctx) return;
    try {
      const src = ctx.createMediaStreamSource(stream);
      const node = ctx.createAnalyser();
      node.fftSize = 512;
      src.connect(node);
      session.analysers.get(userId)?.src.disconnect();
      session.analysers.set(userId, { src, node, data: new Uint8Array(node.fftSize) });
    } catch { /* no analyser: just no ring */ }
  }

  function tick() {
    if (!session) return;
    for (const [userId, a] of session.analysers) {
      a.node.getByteTimeDomainData(a.data);
      const own = userId === me();
      const silenced = own ? session.muted : !!states.get(userId)?.muted;
      const on = levelOf(a.data) > SPEAKING_LEVEL && !silenced;
      if (on === speaking.has(userId)) continue;
      if (on) speaking.add(userId); else speaking.delete(userId);
      for (const el of document.querySelectorAll(`[data-voice-user="${userId}"]`)) el.classList.toggle('speaking', on);
    }
  }

  const micOn = () => micOpen({ muted: effectiveMuted({ muted: session.muted, suppress: mySuppress() }), ptt });
  const applyMic = () => { if (session) for (const t of session.stream.getAudioTracks()) t.enabled = micOn(); };

  /**
   * Volume and deafen for one remote participant. With Web Audio the stream is routed through a gain node (0..200 %) into a second
   * element; the original element then only keeps the stream flowing and stays muted. Without it the element's own volume (max 100 %) is used.
   */
  function applyRemote(userId) {
    if (!session) return;
    const a = session.audios.get(userId);
    const r = session.routes.get(userId);
    const gain = volumeToGain(volumeOf(userId));
    if (r) {
      if (a) a.muted = true;
      r.gain.gain.value = gain;
      r.out.muted = session.deafened;
    } else if (a) {
      a.muted = session.deafened;
      a.volume = Math.min(1, gain);
    }
  }
  const applyAudioState = () => {
    if (!session) return;
    applyMic();
    for (const id of session.audios.keys()) applyRemote(id);
  };

  const canSetSink = () => typeof HTMLMediaElement !== 'undefined' && typeof HTMLMediaElement.prototype.setSinkId === 'function';
  /** Point every playback element at the chosen speaker. Resolves false when the browser refuses. */
  async function applySink() {
    if (!session || !canSetSink()) return true;
    let ok = true;
    const els = [...session.audios.values(), ...[...session.routes.values()].map((r) => r.out)];
    await Promise.all(els.map((el) => el.setSinkId(settings.outputId || '').catch(() => { ok = false; })));
    return ok;
  }

  function dropRoute(userId) {
    const r = session?.routes.get(userId);
    if (!r) return;
    session.routes.delete(userId);
    try { r.src.disconnect(); r.gain.disconnect(); } catch { /* gone */ }
    r.out.srcObject = null;
    r.out.remove();
  }

  function routeRemote(userId, stream) {
    dropRoute(userId);
    const ctx = session.ctx;
    if (!ctx || !ctx.createGain || !ctx.createMediaStreamDestination) return;
    try {
      const src = ctx.createMediaStreamSource(stream);
      const gain = ctx.createGain();
      const dest = ctx.createMediaStreamDestination();
      src.connect(gain); gain.connect(dest);
      const out = h('audio', { autoplay: true });
      out.autoplay = true;
      out.srcObject = dest.stream;
      hiddenAudio.append(out);
      session.routes.set(userId, { src, gain, out });
      if (settings.outputId && canSetSink()) out.setSinkId(settings.outputId).catch(() => {});
      try { const p = out.play?.(); if (p && p.catch) p.catch(() => {}); } catch { /* autoplay attribute still applies */ }
    } catch { /* no routing: the plain element plays it */ }
  }

  function remoteStream(userId, stream) {
    if (!session) return;
    let a = session.audios.get(userId);
    if (!a) {
      a = h('audio', { autoplay: true });
      a.autoplay = true;
      hiddenAudio.append(a);
      session.audios.set(userId, a);
      if (settings.outputId && canSetSink()) a.setSinkId(settings.outputId).catch(() => {});
    }
    a.srcObject = stream;
    try { const p = a.play?.(); if (p && p.catch) p.catch(() => {}); } catch { /* autoplay attribute still applies */ }
    routeRemote(userId, stream);
    applyRemote(userId);
    watchLevel(userId, stream);
  }

  function volumeMenu(guildId, userId) {
    const pct = volumeOf(userId);
    return [
      { label: `${nameOf(guildId, userId)}: volume ${pct}%`, disabled: true },
      { label: 'Adjust volume…', run: () => adjustVolume(guildId, userId) },
      { label: 'Reset volume to 100%', disabled: pct === 100, run: () => setVolume(userId, 100) },
    ];
  }
  function setVolume(userId, pct) {
    volumes = saveVolume(store, me(), volumes, userId, pct);
    applyRemote(userId);
    refresh();
  }
  async function adjustVolume(guildId, userId) {
    const start = volumeOf(userId);
    const slider = h('input', { type: 'range', min: 0, max: MAX_VOLUME, step: 5, value: start, id: 'voice-vol-range', 'aria-label': 'Volume' });
    const shown = h('output', { class: 'voice-vol-out', for: 'voice-vol-range' }, `${start}%`);
    slider.addEventListener('input', () => { shown.textContent = `${clampVolume(slider.value)}%`; volumes[userId] = clampVolume(slider.value); applyRemote(userId); }); // live preview
    const result = await app.dialog({
      title: `Volume for ${nameOf(guildId, userId)}`, text: 'Only you hear this change. 100% is the original level.', submit: 'Save',
      content: h('div', { class: 'voice-vol' }, slider, shown),
    });
    setVolume(userId, result ? slider.value : start); // cancel restores the saved level
  }

  const hooked = new WeakSet();
  // A remote track arrived: the microphone stream (audio, plus the camera once it is on) or a video-only screen share.
  function onTrack(userId, stream) {
    if (!session) return;
    if (!hooked.has(stream)) { hooked.add(stream); stream.addEventListener?.('addtrack', scheduleViews); stream.addEventListener?.('removetrack', scheduleViews); }
    if (classifyStream(stream) === 'screen') session.screens.set(userId, stream);
    else if (session.mains.get(userId) !== stream) { session.mains.set(userId, stream); remoteStream(userId, stream); }
    scheduleViews();
  }

  function peerGone(userId) {
    session?.mains.delete(userId); session?.screens.delete(userId); session?.camViews.delete(userId);
    scheduleViews();
    dropRoute(userId);
    const a = session?.audios.get(userId);
    if (a) { a.srcObject = null; a.remove(); session.audios.delete(userId); }
    try { session?.analysers.get(userId)?.src.disconnect(); } catch { /* gone */ }
    session?.analysers.delete(userId);
    speaking.delete(userId);
  }

  /* ---------- join and leave ---------- */

  async function joinChannel(channel) {
    if (joining || session?.channelId === channel.id) return;
    joining = true;
    let stream = null;
    try {
      loadPrefs();
      if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === 'undefined') { app.toast('Voice is not supported in this browser.'); return; }
      try {
        stream = await navigator.mediaDevices.getUserMedia(audioConstraints(settings));
      } catch (err) {
        const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
        app.toast(denied ? 'Microphone access was denied. Allow it in your browser to join voice.' : 'No usable microphone was found.');
        return;
      }
      let ice = [];
      try { ice = (await app.request('GET', '/api/voice/config'))?.ice_servers ?? []; } catch { /* default: no servers */ }
      if (session) teardown(false); // the server treats the next op 4 as a move
      const next = {
        channelId: channel.id, guildId: channel.guild_id, stream, started: false, muted: false, deafened: false, mutedBefore: false,
        cam: null, screen: null, mains: new Map(), screens: new Map(), camViews: new Map(),
        audios: new Map(), routes: new Map(), analysers: new Map(), ctx: typeof AudioContext === 'function' ? new AudioContext() : null, timer: null, mesh: null,
      };
      session = next;
      stream = null; // now owned by the session
      next.mesh = new VoiceMesh({
        selfId: me(), localStream: next.stream,
        send: (to, signal) => { sendOp(5, { to_user_id: to, channel_id: next.channelId, signal }).catch(() => {}); },
        createPeerConnection: () => new RTCPeerConnection({ iceServers: ice }),
        onRemoteStream: onTrack, onPeerGone: peerGone,
      });
      watchLevel(me(), next.stream);
      next.timer = setInterval(tick, 120);
      applyMic();
      try {
        // a stage starts in the audience, which is muted
        await sendOp(4, { channel_id: channel.id, muted: channel.type === 'stage', deafened: false, video: false, streaming: false });
      } catch (err) {
        if (session === next) teardown(false);
        app.toast(err?.message || 'Could not join the voice channel.');
        refresh();
        return;
      }
      if (session === next) showBar();
      refresh();
      scheduleViews();
    } finally {
      stream?.getTracks().forEach((t) => t.stop());
      joining = false;
      scheduleViews();
    }
  }

  function teardown(report) {
    const s = session;
    if (!s) return;
    session = null;
    clearInterval(s.timer);
    s.mesh.closeAll();
    for (const a of s.audios.values()) { a.srcObject = null; a.remove(); }
    for (const r of s.routes.values()) { try { r.src.disconnect(); r.gain.disconnect(); } catch { /* gone */ } r.out.srcObject = null; r.out.remove(); }
    ptt = pttReduce(ptt, { type: 'blur' });
    for (const a of s.analysers.values()) { try { a.src.disconnect(); } catch { /* gone */ } }
    s.stream.getTracks().forEach((t) => t.stop());
    s.cam?.track.stop();
    s.screen?.stream.getTracks().forEach((t) => t.stop());
    try { const p = s.ctx?.close?.(); if (p && p.catch) p.catch(() => {}); } catch { /* already closed */ }
    speaking.clear();
    bar?.remove();
    bar = null;
    barSync = () => {};
    if (report) sendOp(4, { channel_id: null, muted: false, deafened: false }).catch(() => {});
    scheduleViews();
  }

  function leave(report = true) {
    teardown(report);
    refresh();
  }

  /* ---------- camera and screen share ---------- */

  const mediaDenied = (err) => err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');

  function stopCamera(report) {
    const target = session;
    const c = target?.cam;
    if (!c) return;
    target.cam = null;
    target.camViews.delete(me());
    target.mesh.removeLocalTrack(c.track);
    c.track.stop();
    if (report) reportState();
    barSync(); scheduleViews();
  }
  function stopScreen(report) {
    const target = session;
    const sc = target?.screen;
    if (!sc) return;
    target.screen = null;
    target.mesh.removeLocalTrack(sc.track);
    sc.stream.getTracks().forEach((t) => t.stop());
    if (report) reportState();
    barSync(); scheduleViews();
  }

  async function toggleCamera() {
    const target = session;
    if (!target || target.mediaBusy) return;
    if (target.cam) { stopCamera(true); return; }
    if (mySuppress()) { app.toast('Request to speak first. The audience cannot use video.'); return; }
    if (!navigator.mediaDevices?.getUserMedia) { app.toast('Video is not supported in this browser.'); return; }
    target.mediaBusy = true;
    try {
      let stream;
      try { stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } }); } catch (err) {
        app.toast(mediaDenied(err) ? 'Camera access was denied. Allow it in your browser to turn on video.' : 'No usable camera was found.');
        return;
      }
      const track = stream.getVideoTracks()[0];
      if (!track || session !== target || target.cam || mySuppress()) { stream.getTracks().forEach((t) => t.stop()); return; }
      target.cam = { track, preview: new MediaStream([track]) };
      track.addEventListener('ended', () => { if (session === target && target.cam?.track === track) stopCamera(true); });
      target.mesh.addLocalTrack(track, target.stream); // grouped with the microphone, so peers get it on the same stream
      reportState();
      barSync(); scheduleViews();
    } finally { target.mediaBusy = false; }
  }

  async function toggleScreen() {
    const target = session;
    if (!target || target.mediaBusy) return;
    if (target.screen) { stopScreen(true); return; }
    if (mySuppress()) { app.toast('Request to speak first. The audience cannot share a screen.'); return; }
    if (!navigator.mediaDevices?.getDisplayMedia) { app.toast('Screen sharing is not supported in this browser.'); return; }
    target.mediaBusy = true;
    try {
      let stream;
      try { stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }); } catch (err) {
        if (err && err.name !== 'NotAllowedError' && err.name !== 'AbortError') app.toast('Could not start screen sharing.'); // closing the picker is not an error
        return;
      }
      const track = stream.getVideoTracks()[0];
      if (!track || session !== target || target.screen || mySuppress()) { stream.getTracks().forEach((t) => t.stop()); return; }
      target.screen = { track, stream };
      track.addEventListener('ended', () => { if (session === target && target.screen?.track === track) stopScreen(true); }); // the browser's own "Stop sharing"
      target.mesh.addLocalTrack(track, stream); // its own stream with no audio: peers recognise it as a screen
      reportState();
      barSync(); scheduleViews();
    } finally { target.mediaBusy = false; }
  }

  /* ---------- voice bar ---------- */

  function showBar() {
    bar?.remove();
    const channel = app.state.channels.get(session.channelId);
    const inDm = channel?.type === 'dm';
    const mute = h('button', { class: 'voice-btn', type: 'button', onclick: () => toggle('muted') }, 'Mute');
    const deafen = h('button', { class: 'voice-btn', type: 'button', onclick: () => toggle('deafened') }, 'Deafen');
    const camera = h('button', { class: 'voice-btn', type: 'button', onclick: () => toggleCamera() }, 'Camera on');
    const share = h('button', { class: 'voice-btn', type: 'button', onclick: () => toggleScreen() }, 'Share screen');
    const leaveBtn = h('button', { class: 'voice-btn voice-leave', type: 'button', onclick: () => leave() }, 'Leave');
    const settingsBtn = h('button', { class: 'voice-btn', type: 'button', 'aria-haspopup': 'dialog', onclick: (e) => openSettings(e.currentTarget) }, 'Voice settings');
    const pttState = h('span', { class: 'voice-ptt', hidden: true });
    const live = h('span', { class: 'voice-live' }, 'Voice connected');
    const extras = h('div', { class: 'voice-actions voice-extras', hidden: true });
    let extrasSig = '';
    const syncExtras = () => {
      let list = [];
      try { list = app.use('voiceBarActions')?.() ?? []; } catch { list = []; }
      list = (Array.isArray(list) ? list : []).filter((a) => a && typeof a.label === 'string');
      const sig = list.map((a) => `${a.id}|${a.label}|${a.icon ?? ''}`).join('\n');
      if (sig === extrasSig) return;
      extrasSig = sig;
      extras.replaceChildren(...list.map((a) => h('button', {
        class: 'voice-btn', type: 'button', title: a.label, 'aria-label': a.label, 'data-action': a.id,
        onclick: (e) => { try { const r = a.run?.(e.currentTarget); if (r && r.catch) r.catch(() => {}); } catch { /* an action's bug stays its own */ } },
      }, a.icon ? app.icon(a.icon) : null, h('span', null, a.label))));
      extras.hidden = list.length === 0;
    };
    const sync = () => {
      const suppressed = mySuppress();
      const muted = effectiveMuted({ muted: session.muted, suppress: suppressed });
      pttState.hidden = !ptt.enabled;
      const talking = ptt.held && !muted;
      pttState.textContent = muted ? 'PTT: muted' : talking ? 'PTT: talking' : `PTT: hold ${keyLabel(ptt.key)} to talk`;
      pttState.classList.toggle('on', talking);
      mute.setAttribute('aria-pressed', String(muted));
      deafen.setAttribute('aria-pressed', String(session.deafened));
      mute.textContent = suppressed ? 'Muted (audience)' : session.muted ? 'Unmute' : 'Mute';
      mute.disabled = suppressed; // the audience cannot unmute until a speaker role is granted
      deafen.textContent = session.deafened ? 'Undeafen' : 'Deafen';
      camera.setAttribute('aria-pressed', String(!!session.cam));
      camera.textContent = session.cam ? 'Camera off' : 'Camera on';
      share.hidden = !navigator.mediaDevices?.getDisplayMedia;
      share.setAttribute('aria-pressed', String(!!session.screen));
      share.textContent = session.screen ? 'Stop sharing' : 'Share screen';
      for (const b of [camera, share]) { b.disabled = suppressed; b.title = suppressed ? 'Request to speak first' : ''; }
      live.textContent = channel?.type === 'stage' ? (suppressed ? 'Stage: audience' : 'Stage: speaker') : inDm ? 'In a call' : 'Voice connected';
      syncExtras();
    };
    function toggle(which) {
      if (!session) return;
      if (which === 'deafened') {
        session.deafened = !session.deafened;
        if (session.deafened) { session.mutedBefore = session.muted; session.muted = true; } else session.muted = session.mutedBefore;
      } else if (!session.deafened && !mySuppress()) session.muted = !session.muted; // deafened implies muted until undeafened
      applyAudioState(); sync(); reportState();
    }
    barSync = sync;
    bar = h('div', { class: 'voice-bar', role: 'group', 'aria-label': 'Voice controls' },
      h('div', { class: 'voice-status' }, live, h('span', { class: 'voice-where' }, inDm ? titleOf(channel) : channel?.name ?? ''), pttState),
      h('div', { class: 'voice-actions' }, mute, deafen),
      h('div', { class: 'voice-actions' }, camera, share),
      extras,
      h('div', { class: 'voice-actions' }, settingsBtn, leaveBtn));
    sync();
    app.sideBottom.append(bar);
  }

  /* ---------- voice settings ---------- */

  async function applySettings(next) {
    const target = session;
    if (target && needsReacquire(settings, next)) {
      let fresh;
      try { fresh = await navigator.mediaDevices.getUserMedia(audioConstraints(next)); } catch { throw new Error('Could not open that microphone. Your settings were not changed.'); }
      const track = fresh.getAudioTracks()[0];
      fresh.getTracks().filter((t) => t !== track).forEach((t) => t.stop());
      if (!track || session !== target) { track?.stop(); if (!track) throw new Error('Could not open that microphone. Your settings were not changed.'); return; }
      track.enabled = micOpen({ muted: target.muted, ptt: pttReduce(ptt, { type: 'config', enabled: next.ptt, key: next.pttKey }) });
      await target.mesh.replaceLocalTrack(track); // every peer's sender, no renegotiation; the old track is stopped
      if (session === target) watchLevel(me(), target.stream);
    }
    settings = normalizeSettings(next);
    saveSettings(store, me(), settings);
    ptt = pttReduce(ptt, { type: 'config', enabled: settings.ptt, key: settings.pttKey });
    applyAudioState();
    barSync();
    if (!(await applySink())) app.toast('This browser could not switch to that speaker.');
  }

  async function openSettings(opener) {
    let devices = [];
    try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { /* no device list: defaults only */ }
    let key = settings.pttKey;
    let capturing = false;
    const keyBtn = h('button', { class: 'btn voice-key', type: 'button', 'aria-label': 'Push-to-talk key, press to change' }, keyLabel(key));
    const showKey = () => { keyBtn.textContent = capturing ? 'Press a key…' : keyLabel(key); };
    keyBtn.addEventListener('click', () => { capturing = true; showKey(); });
    keyBtn.addEventListener('blur', () => { capturing = false; showKey(); });
    keyBtn.addEventListener('keydown', (e) => {
      if (!capturing || ['Tab', 'Escape', 'Enter'].includes(e.key) || e.repeat) return;
      e.preventDefault(); e.stopPropagation();
      key = e.code; capturing = false; showKey();
    });
    const fields = [
      { name: 'inputId', label: 'Microphone', type: 'select', options: deviceOptions(devices, 'audioinput', settings.inputId), value: settings.inputId },
      canSetSink()
        ? { name: 'outputId', label: 'Speakers', type: 'select', options: deviceOptions(devices, 'audiooutput', settings.outputId), value: settings.outputId }
        : null,
      { name: 'noiseSuppression', label: 'Noise suppression', type: 'checkbox', value: settings.noiseSuppression },
      { name: 'echoCancellation', label: 'Echo cancellation', type: 'checkbox', value: settings.echoCancellation },
      { name: 'ptt', label: 'Push to talk (your microphone is open only while the key is held)', type: 'checkbox', value: settings.ptt },
    ].filter(Boolean);
    await app.dialog({
      title: 'Voice settings', fields, submit: 'Save',
      text: canSetSink() ? null : 'This browser cannot choose a speaker; it uses the system default.',
      content: h('div', { class: 'voice-keyrow' }, h('span', null, 'Push-to-talk key'), keyBtn),
      onSubmit: (v) => applySettings({ ...settings, ...v, outputId: v.outputId ?? settings.outputId, pttKey: key }),
    });
    if (opener?.isConnected) opener.focus();
  }

  /* ---------- push to talk ---------- */

  const pttEvent = (ev) => {
    const before = ptt;
    ptt = pttReduce(ptt, ev);
    if (ptt === before) return false;
    applyMic(); barSync();
    return true;
  };
  document.addEventListener('keydown', (e) => {
    if (!session || e.repeat || !ptt.enabled || e.code !== ptt.key || isEditableTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    if (pttEvent({ type: 'down', code: e.code })) e.preventDefault();
  });
  document.addEventListener('keyup', (e) => { if (session && pttEvent({ type: 'up', code: e.code })) e.preventDefault(); });
  window.addEventListener('blur', () => { if (session) pttEvent({ type: 'blur' }); });
  document.addEventListener('visibilitychange', () => { if (session && document.hidden) pttEvent({ type: 'blur' }); });

  /* ---------- channel views: participant tiles and the stage (3.16.5) ---------- */

  function scheduleViews() {
    if (paintQueued) return;
    paintQueued = true;
    queueMicrotask(() => {
      paintQueued = false;
      for (const v of [...views]) { try { v.update(); } catch { /* one broken view must not stop the rest */ } }
      if (session) barSync();
    });
  }

  const call = async (method, path, body) => {
    try { return { ok: true, data: await app.request(method, path, body === undefined ? undefined : { body }) }; } catch (err) {
      app.toast(err?.message || 'That did not work.');
      return { ok: false };
    }
  };

  function camStreamOf(id) {
    if (!session) return null;
    if (id === me()) return session.cam ? session.cam.preview : null;
    const track = session.mains.get(id)?.getVideoTracks?.()[0];
    if (!track) return null;
    const cached = session.camViews.get(id);
    if (cached && cached.track === track) return cached.stream;
    const stream = new MediaStream([track]); // video only: the microphone stream's audio plays elsewhere
    session.camViews.set(id, { track, stream });
    return stream;
  }
  function screenStreamOf(id) {
    if (!session) return null;
    const st = id === me() ? session.screen?.stream : session.screens.get(id);
    return st && st.getVideoTracks().length ? st : null;
  }

  const fullscreen = (el) => {
    try {
      const p = document.fullscreenElement === el ? document.exitFullscreen() : el.requestFullscreen?.();
      if (p && p.catch) p.catch(() => {});
    } catch { /* fullscreen refused */ }
  };

  function makeTile(v, key) {
    const t = { key, mode: '', stream: null, video: null, media: h('div', { class: 'vc-media' }), label: h('div', { class: 'vc-label' }) };
    t.el = h('div', { class: 'vc-tile', role: 'button', tabindex: '0', 'aria-pressed': 'false' }, t.media, t.label);
    const toggleFocus = () => { v.focus = v.focus === key ? null : key; v.update(); };
    t.el.addEventListener('click', toggleFocus);
    t.el.addEventListener('dblclick', () => fullscreen(t.el));
    t.el.addEventListener('keydown', (e) => {
      if (e.target !== t.el || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleFocus(); } else if (e.key === 'f' || e.key === 'F') { e.preventDefault(); fullscreen(t.el); }
    });
    return t;
  }

  function paintTile(v, t, item, guildId) {
    const screen = item.kind === 'screen';
    const s = states.get(item.user_id);
    const user = userOf(guildId, item.user_id);
    const name = nameOf(guildId, item.user_id);
    t.el.className = 'vc-tile' + (screen ? ' screen' : '') + (v.focus === item.key ? ' focus' : '') + (!screen && speaking.has(item.user_id) ? ' speaking' : '');
    if (screen) t.el.removeAttribute('data-voice-user'); else t.el.setAttribute('data-voice-user', item.user_id);
    t.el.setAttribute('aria-pressed', String(v.focus === item.key));
    const stream = screen ? screenStreamOf(item.user_id) : item.kind === 'camera' ? camStreamOf(item.user_id) : null;
    if (stream) {
      if (t.mode !== 'video') {
        t.video = h('video', { autoplay: true, playsinline: true, muted: true, 'aria-hidden': 'true' });
        t.video.muted = true;
        t.media.replaceChildren(t.video);
        t.mode = 'video'; t.stream = null;
      }
      if (t.stream !== stream) {
        t.video.srcObject = stream; t.stream = stream;
        try { const p = t.video.play?.(); if (p && p.catch) p.catch(() => {}); } catch { /* autoplay still applies */ }
      }
    } else {
      const mode = screen ? 'wait' : 'avatar';
      if (t.mode !== mode || (mode === 'avatar' && t.userId !== item.user_id)) {
        if (t.video) t.video.srcObject = null;
        t.media.replaceChildren(screen ? h('span', { class: 'vc-wait' }, 'Starting screen share…') : user ? app.avatar(user, 'vc-avatar') : h('span', { class: 'vc-wait' }));
        t.mode = mode; t.stream = null; t.video = null; t.userId = item.user_id;
      }
    }
    const flags = [];
    if (!screen && s) {
      if (s.request_to_speak_at) flags.push('hand raised');
      if (s.deafened) flags.push('deafened'); else if (s.muted && !s.suppress) flags.push('muted');
    }
    const text = screen ? `${name}'s screen` : name;
    t.label.replaceChildren(h('span', { class: 'vc-name' }, text), ...flags.map((f) => h('span', { class: 'vc-flag' }, f)));
    t.el.setAttribute('aria-label', `${text}${flags.length ? ', ' + flags.join(', ') : ''}. Press Enter to focus, F for full screen.`);
  }

  // Rebuilt widgets lose focus; give it back to the control with the same key.
  function keepFocus(container, fn) {
    const active = document.activeElement;
    const key = active && container.contains(active) ? active.getAttribute('data-vc-focus') : null;
    fn();
    if (key) { for (const el of container.querySelectorAll('[data-vc-focus]')) if (el.getAttribute('data-vc-focus') === key) { el.focus(); break; } }
  }

  // the one way in (or out) is a button; the rest are words, as in the settings sheets
  const vcButton = (label, key, run, extra = {}) => h('button', { class: 'st-word vc-btn', type: 'button', 'data-vc-focus': key, onclick: run, ...extra }, label);

  async function startOrEditTopic(channel, current) {
    await app.dialog({
      kicker: 'stage · ' + channel.name, tile: 'stage',
      title: current ? 'Edit stage topic' : 'Start the stage', submitLabel: current ? 'Save' : 'Start stage',
      text: 'The topic tells the audience what this stage is about.',
      fields: [{ name: 'topic', label: 'Topic', maxlength: 120, value: current || '' }],
      onSubmit: async ({ topic }) => {
        const t = String(topic ?? '').trim();
        if (!t) throw new Error('Enter a topic.');
        await app.request('PUT', `/api/channels/${encodeURIComponent(channel.id)}/stage`, { topic: t });
      },
    });
  }

  function paintView(v) {
    const channel = app.state.channels.get(v.channelId);
    if (!channel) return;
    const guild = app.state.guilds.get(channel.guild_id);
    const stage = channel.type === 'stage';
    const inHere = session?.channelId === channel.id;
    const everyone = participants(channel.id);
    const mine = states.get(me());
    const manage = !!guild && app.can('manage_channels', guild);
    const instance = stageInstances.get(channel.id);
    const { speakers, audience } = stage ? stageRoles(everyone, channel.id) : { speakers: everyone, audience: [] };
    const cid = encodeURIComponent(channel.id);

    v.kicker.textContent = (stage ? (instance ? 'stage · live · ' : 'stage · ') : 'voice · ') + channel.name;
    v.tile.replaceChildren(app.icon(stage ? 'stage' : 'speaker'));
    v.tile.classList.toggle('is-live', !!(stage && instance));
    v.banner.textContent = stage ? (instance ? instance.topic : 'No stage is live') : everyone.length ? `${everyone.length} in the room` : 'An empty room';
    v.banner.classList.toggle('muted', stage ? !instance : !everyone.length);
    v.sub.textContent = (stage ? 'on stage' : 'in the room') + (speakers.length ? ' · ' + speakers.length : '');

    // controls
    const hand = !!(inHere && mine?.request_to_speak_at);
    const ctlSig = JSON.stringify([inHere, joining, stage, inHere && !!mine?.suppress, hand, manage, !!instance, instance?.topic]);
    if (ctlSig !== v.ctlSig) {
      v.ctlSig = ctlSig;
      keepFocus(v.controls, () => {
        const btns = [];
        if (!inHere) btns.push(vcButton(stage ? 'Join stage' : 'Join voice', 'join', () => joinChannel(channel), { disabled: joining, class: 'btn btn-primary vc-btn vc-main' }));
        else btns.push(vcButton('Leave', 'leave', () => leave(), { class: 'btn vc-btn vc-main' }));
        if (stage && inHere && mine) {
          if (mine.suppress) {
            btns.push(vcButton(hand ? 'Lower hand' : 'Request to speak', 'hand', () => call('PATCH', `/api/channels/${cid}/voice-states/@me`, { request_to_speak: !hand })));
            if (manage) btns.push(vcButton('Become a speaker', 'self-up', () => call('PATCH', `/api/channels/${cid}/voice-states/@me`, { suppress: false })));
          } else btns.push(vcButton('Move to audience', 'self-down', () => call('PATCH', `/api/channels/${cid}/voice-states/@me`, { suppress: true })));
        }
        if (stage && manage) {
          if (instance) {
            btns.push(vcButton('Edit topic', 'topic', () => startOrEditTopic(channel, instance.topic)));
            btns.push(vcButton('End stage', 'end', () => call('DELETE', `/api/channels/${cid}/stage`), { class: 'st-word danger vc-btn' }));
          } else btns.push(vcButton('Start stage', 'start', () => startOrEditTopic(channel, '')));
        }
        v.controls.replaceChildren(...btns);
      });
    }

    // tiles
    const items = tileItems(speakers, { hasCamera: (id) => !!camStreamOf(id) });
    paintGrid(v, items, channel.guild_id);
    v.empty.hidden = items.length > 0;

    v.empty.textContent = stage ? (instance ? 'Nobody is on stage yet.' : 'Nobody is on stage. Start the stage to give it a topic.') : 'Nobody is here yet. Join to start talking.';

    // stage lists
    // the speaker and audience lists are for a room with people in it; an empty stage says so once, in the slot above
    v.people.hidden = !stage || !everyone.length;
    if (v.people.hidden) return;
    const row = (s) => ({ id: s.user_id, name: nameOf(channel.guild_id, s.user_id), hand: s.request_to_speak_at || '' });
    const peopleSig = JSON.stringify([manage, me(), audience.map(row), manage ? speakers.map(row) : []]);
    if (peopleSig === v.peopleSig) return;
    v.peopleSig = peopleSig;
    const list = (title, rows, action) => h('section', { class: 'vc-section' },
      h('h3', { class: 'st-sub vc-sub' }, rows.length ? `${title.toLowerCase()} · ${rows.length}` : title.toLowerCase()),
      rows.length ? h('ul', { class: 'vc-list' }, rows.map((r) => h('li', { class: 'vc-row' },
        h('span', { class: 'vc-row-name' }, r.name),
        r.hand && h('span', { class: 'vc-flag' }, 'hand raised'),
        action && r.id !== me() && vcButton(action.label, `${action.key}-${r.id}`, () => call('PATCH', `/api/channels/${cid}/voice-states/${encodeURIComponent(r.id)}`, { suppress: action.suppress }),
          { 'aria-label': `${action.label}: ${r.name}` })))) : h('p', { class: 'vc-none' }, title === 'Audience' ? 'The audience is empty.' : 'Nobody is speaking.'));
    keepFocus(v.people, () => {
      v.people.replaceChildren(
        ...(manage ? [list('Speakers', speakers.map(row), { label: 'Move to audience', key: 'down', suppress: true })] : []),
        list('Audience', audience.map(row), manage ? { label: 'Invite to speak', key: 'up', suppress: false } : null));
    });
  }

  // The tiles of a view (a voice channel's, or a DM call's stage), kept in layout order with their elements reused.
  function paintGrid(v, items, guildId) {
    if (v.focus && !items.some((i) => i.key === v.focus)) v.focus = null;
    const layout = tileLayout(items, v.focus);
    const byKey = new Map(items.map((i) => [i.key, i]));
    for (const [key, t] of v.tiles) if (!byKey.has(key)) { if (t.video) t.video.srcObject = null; t.el.remove(); v.tiles.delete(key); }
    const els = [];
    for (const key of layout.order) {
      let t = v.tiles.get(key);
      if (!t) { t = makeTile(v, key); v.tiles.set(key, t); }
      paintTile(v, t, byKey.get(key), guildId);
      els.push(t.el);
    }
    const current = [...v.grid.children];
    if (current.length !== els.length || current.some((el, i) => el !== els[i])) {
      const refocus = els.includes(document.activeElement) ? document.activeElement : null;
      v.grid.replaceChildren(...els);
      for (const el of els) { const vid = el.querySelector('video'); if (vid && vid.paused) { try { const p = vid.play?.(); if (p && p.catch) p.catch(() => {}); } catch { /* ignore */ } } }
      refocus?.focus();
    }
    v.grid.style.setProperty('--vc-cols', String(layout.columns));
    v.grid.classList.toggle('has-focus', !!layout.focus);
  }

  /* ---------- the DM call stage (FEATURES.md 3.18.5) ---------- */
  // Under the header of the DM you are calling in, while anyone in the call has a camera or a screen share on.
  const dmStage = {
    channelId: null, focus: null, tiles: new Map(),
    grid: h('div', { class: 'vc-grid', role: 'group', 'aria-label': 'Call video' }),
  };
  dmStage.el = h('section', { class: 'call-stage', 'aria-label': 'Call video', hidden: true }, dmStage.grid);
  const clearStage = () => {
    for (const t of dmStage.tiles.values()) { if (t.video) t.video.srcObject = null; t.el.remove(); }
    dmStage.tiles.clear(); dmStage.focus = null;
    dmStage.el.hidden = true;
    if (document.fullscreenElement && dmStage.el.contains(document.fullscreenElement)) { try { document.exitFullscreen().catch(() => {}); } catch { /* ignore */ } }
  };
  dmStage.update = () => {
    const id = dmStage.channelId;
    const on = !!id && session?.channelId === id && app.state.channelId === id && dmStage.el.isConnected;
    const items = on ? tileItems(participants(id), { hasCamera: (uid) => !!camStreamOf(uid) }) : [];
    if (!items.some((i) => i.kind !== 'avatar')) { clearStage(); return; }
    dmStage.el.hidden = false;
    paintGrid(dmStage, items, null);
  };
  views.add(dmStage);
  // Header decorators do not run for a page without a channel (the conversations list, an empty space), so a move
  // anywhere takes the stage away unless it is to the DM itself.
  const offDm = () => {
    if (app.state.channels.get(app.state.channelId)?.type !== 'dm') { dmStage.channelId = null; dmStage.el.remove(); }
    scheduleViews();
  };
  app.on('channel-selected', offDm);
  app.on('guild-selected', offDm);
  app.addHeaderDecorator((channel, guild, header) => {
    dmStage.channelId = channel?.type === 'dm' ? channel.id : null;
    if (dmStage.channelId && header?.after) { if (dmStage.el.previousElementSibling !== header) header.after(dmStage.el); } else dmStage.el.remove();
    scheduleViews();
  });

  function renderView(container, channel) {
    const v = {
      channelId: channel.id, focus: null, tiles: new Map(), ctlSig: '', peopleSig: '',
      banner: h('p', { class: 'vc-banner', role: 'status' }), controls: h('div', { class: 'vc-controls' }),
      kicker: h('span', { class: 'st-kicker vc-kicker' }), tile: h('span', { class: 'st-tile vc-tile-icon', 'aria-hidden': 'true' }),
      sub: h('div', { class: 'st-sub vc-room' }),
      grid: h('div', { class: 'vc-grid', role: 'group', 'aria-label': 'Participants' }), empty: h('p', { class: 'slot-empty vc-empty' }),
      people: h('div', { class: 'vc-people' }),
    };
    v.update = () => paintView(v);
    container.classList.add('vc-view');
    container.replaceChildren(h('div', { class: 'vc-head' }, v.tile, h('div', { class: 'vc-head-text' }, v.kicker, v.banner)),
      v.controls, v.sub, v.grid, v.empty, v.people);
    views.add(v);
    v.update();
    return () => {
      views.delete(v);
      for (const t of v.tiles.values()) if (t.video) t.video.srcObject = null;
      if (document.fullscreenElement && container.contains(document.fullscreenElement)) { try { document.exitFullscreen().catch(() => {}); } catch { /* ignore */ } }
    };
  }
  app.addChannelView('voice', { render: renderView, composer: false });
  app.addChannelView('stage', { render: renderView, composer: false });

  /* ---------- events ---------- */

  function onState(s) {
    if (!s || typeof s.user_id !== 'string') return;
    const prev = applyVoiceState(states, s);
    if (session) {
      if (s.user_id === me()) {
        if (s.channel_id !== session.channelId) {
          if (!joining) { app.toast('You were disconnected from voice.'); leave(false); }
          scheduleViews();
          return;
        }
        if (!session.started) {
          session.started = true; // our own join echo: everyone listed before it was here first, so we offer to them
          for (const other of participants(session.channelId)) if (other.user_id !== me()) session.mesh.connect(other.user_id);
        }
        if (s.suppress) { stopCamera(false); stopScreen(false); } // moved to the audience: the server already cleared video and sharing
        if (prev && prev.channel_id === s.channel_id && !!prev.suppress !== !!s.suppress) { applyAudioState(); reportState(); } // the mute shown to others follows the role
        barSync();
      } else if (s.channel_id !== session.channelId && prev?.channel_id === session.channelId) {
        session.mesh.peerLeft(s.user_id);
      }
    }
    refresh();
    scheduleViews();
    if (s.guild_id === null || prev?.guild_id === null) callsChanged();
  }

  app.on('dispatch', (t, d) => {
    if (t === 'VOICE_STATE_UPDATE') onState(d);
    else if (t === 'VOICE_SIGNAL' && session && d && d.channel_id === session.channelId) session.mesh.handle(d.from_user_id, d.signal);
    else if (t === 'STAGE_INSTANCE_UPDATE') { if (applyStageInstance(stageInstances, d)) scheduleViews(); }
    else if (t === 'GUILD_CREATE') { for (const si of Array.isArray(d?.stage_instances) ? d.stage_instances : []) applyStageInstance(stageInstances, si); scheduleViews(); }
    else if (t === 'CHANNEL_DELETE' && d) {
      statuses.delete(d.id);
      if (stageInstances.delete(d.id)) scheduleViews();
      if (session?.channelId === d.id) leave(false); // removed from the group, or lost sight of the channel: the server already dropped us
      for (const [id, st] of states) if (st.channel_id === d.id) states.delete(id);
      if (calls.delete(d.id)) callsChanged();
      refresh();
    }
    else if (t === 'CALL_UPDATE') { applyCall(d); callsChanged(); }
    else if (t === 'VOICE_STATUS_UPDATE' && d) { if (d.status) statuses.set(d.channel_id, d.status); else statuses.delete(d.channel_id); refresh(); }
  });

  app.on('ready', (d) => {
    if (!session) loadPrefs();
    states.clear();
    stageInstances.clear();
    statuses.clear();
    for (const s of d?.voice_states ?? []) if (s && s.channel_id) states.set(s.user_id, s);
    for (const vs of d?.voice_statuses ?? []) if (vs?.status) statuses.set(vs.channel_id, vs.status);
    calls.clear();
    for (const c of d?.calls ?? []) applyCall(c);
    for (const g of Array.isArray(d?.guilds) ? d.guilds : []) for (const si of Array.isArray(g?.stage_instances) ? g.stage_instances : []) applyStageInstance(stageInstances, si);
    if (session && !joining && !states.has(me())) { app.toast('You were disconnected from voice.'); leave(false); } else refresh();
    scheduleViews();
    callsChanged();
  });

  app.on('logout', () => { teardown(false); states.clear(); stageInstances.clear(); statuses.clear(); calls.clear(); syncRing(); resetPrefs(); });

  window.addEventListener('pagehide', () => {
    if (!session) return;
    // best effort: the server also leaves voice when the stream closes
    try {
      app.authFetch('/gateway/ops', {
        method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 4, d: { channel_id: null, muted: false, deafened: false } }),
      }).catch(() => {});
    } catch { /* unloading */ }
    teardown(false);
  });
}
