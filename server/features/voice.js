// Voice channels: in-memory voice state plus WebRTC signalling relay (FEATURES.md 3.2),
// extended with video, screen share and stage channels (3.16.5).
const SIGNAL_TYPES = new Set(['offer', 'answer', 'candidate']);
const MAX_SIGNAL_BYTES = 48 * 1024; // an offer carrying audio plus cameras and screen shares both ways; the ops body cap is 64 KB
const MAX_TOPIC = 120;
const MAX_STATUS = 100;

export function setup(api) {
  const { hooks, helpers, store, bus, HttpError } = api;
  // user id -> { guild_id, channel_id, user_id, muted, deafened, video, streaming, suppress, request_to_speak_at }
  const states = new Map();
  const stages = new Map(); // stage channel id -> { channel_id, guild_id, topic }; lives only while someone is in the channel
  const statuses = new Map(); // voice channel id -> { channel_id, guild_id, status }; cleared when the channel empties (3.18.3)
  const ringMs = Math.min(120, Math.max(1, Number(api.config?.ringSeconds) || 30)) * 1000; // how long a DM call rings (3.18.4)
  const iceServers = Array.isArray(api.config?.iceServers) ? api.config.iceServers : [];
  const invalidChannel = () => new HttpError(400, 'invalid_channel', 'Not a voice channel you can join.');
  const invalidState = (what) => new HttpError(400, 'invalid_state', `${what} must be true or false.`);
  const notInChannel = () => new HttpError(400, 'not_in_channel', 'Both users must be in that voice channel.');

  hooks.channelTypes.stage = { text: false };

  // A DM call's voice states go to the DM's participants; a guild's to the guild.
  const targetOf = (guildId, channelId) => (guildId ? { guild_id: guildId } : helpers.audienceFor(store.getChannel(channelId) ?? { id: channelId, guild_id: null, type: 'dm' }));
  const publish = (state, channelId = state.channel_id) => {
    helpers.dispatch('VOICE_STATE_UPDATE', { ...state }, targetOf(state.guild_id, channelId));
    try { bus.emit('voice-state', { ...state }); } catch { /* a listener's bug must not break voice */ }
  };
  const stageUpdate = (channelId, guildId, topic) => helpers.dispatch('STAGE_INSTANCE_UPDATE', { channel_id: channelId, guild_id: guildId, topic }, { guild_id: guildId });
  const occupied = (channelId) => { for (const s of states.values()) if (s.channel_id === channelId) return true; return false; };
  const endStageIfEmpty = (channelId) => {
    const st = stages.get(channelId);
    if (st && !occupied(channelId)) { stages.delete(channelId); stageUpdate(channelId, st.guild_id, null); }
    const vs = statuses.get(channelId);
    if (vs && !occupied(channelId)) { statuses.delete(channelId); statusUpdate(vs.guild_id, channelId, null); }
    if (calls.has(channelId) && !occupied(channelId)) endCall(channelId);
  };

  /* ---------- calls in DMs (3.18.4) ---------- */
  const calls = new Map(); // dm channel id -> { ringing: Set of user ids, timer }
  const inDm = (userId, channelId) => { try { helpers.channelFor({ id: userId }, channelId); return true; } catch { return false; } };
  const participantsOf = (channelId) => { const t = targetOf(null, channelId); return Array.isArray(t.user_ids) ? t.user_ids.map(String) : []; };
  const callShape = (channelId) => ({ channel_id: channelId, active: calls.has(channelId), ringing: [...(calls.get(channelId)?.ringing ?? [])] });
  const callUpdate = (channelId) => helpers.dispatch('CALL_UPDATE', callShape(channelId), targetOf(null, channelId));
  const stopRinging = (channelId) => {
    const call = calls.get(channelId);
    if (!call || call.ringing.size === 0) return;
    call.ringing.clear();
    clearTimeout(call.timer);
    callUpdate(channelId);
  };
  const ring = (channelId, who) => {
    const call = calls.get(channelId);
    const inCall = new Set([...states.values()].filter((x) => x.channel_id === channelId).map((x) => x.user_id));
    for (const id of who) if (!inCall.has(id)) call.ringing.add(id);
    clearTimeout(call.timer);
    call.timer = call.ringing.size ? setTimeout(() => stopRinging(channelId), ringMs) : null;
    call.timer?.unref?.();
  };
  function endCall(channelId) {
    clearTimeout(calls.get(channelId)?.timer);
    calls.delete(channelId);
    callUpdate(channelId);
  }
  const sql = {};
  const once = (key, text) => { try { return (sql[key] ??= api.db.prepare(text)); } catch { return null; } }; // null: that feature is off
  const isBlocked = (a, b) => !!once('blocked', "SELECT 1 AS x FROM relationships WHERE type = 'blocked' AND ((user_id = ? AND other_id = ?) OR (user_id = ? AND other_id = ?))")?.get(a, b, b, a);
  const isGroup = (channelId) => !!once('group', 'SELECT 1 AS x FROM dm_groups WHERE channel_id = ?')?.get(channelId);
  // In a one-to-one DM, either side having blocked the other stops calls and ringing.
  const blockedIn = (userId, channelId) => {
    if (isGroup(channelId)) return false;
    const peer = participantsOf(channelId).find((id) => id !== userId);
    return !!peer && isBlocked(userId, peer);
  };
  const statusUpdate = (guildId, channelId, status) => helpers.dispatch('VOICE_STATUS_UPDATE', { guild_id: guildId, channel_id: channelId, status }, { guild_id: guildId });
  const drop = (userId) => {
    const old = states.get(userId);
    if (!old) return;
    states.delete(userId);
    publish({ ...old, channel_id: null, muted: false, deafened: false, video: false, streaming: false, suppress: false, request_to_speak_at: null }, old.channel_id);
    endStageIfEmpty(old.channel_id);
  };
  const visibleTo = (userId, state) => {
    try { return helpers.canView(userId, store.getChannel(state.channel_id)); } catch { return false; }
  };

  hooks.ops[4] = ({ user, d }) => {
    if (d.channel_id === null || d.channel_id === undefined) { drop(user.id); return; }
    if (typeof d.channel_id !== 'string' || !d.channel_id || d.channel_id.length > 32) throw invalidChannel();
    let channel;
    try { ({ channel } = helpers.channelFor(user, d.channel_id)); } catch { throw invalidChannel(); }
    const dm = channel.type === 'dm' && channel.guild_id === null;
    if (!dm && ((channel.type !== 'voice' && channel.type !== 'stage') || channel.guild_id === null)) throw invalidChannel();
    if (dm && blockedIn(user.id, channel.id)) throw new HttpError(403, 'blocked', 'You cannot call this person.');
    // Only a user with an open gateway stream may hold a voice state (it is dropped on disconnect).
    if (helpers.isConnected && !helpers.isConnected(user.id)) throw new HttpError(400, 'not_connected', 'Open the gateway before joining voice.');
    for (const key of ['video', 'streaming']) if (d[key] !== undefined && typeof d[key] !== 'boolean') throw invalidState(key);
    const muted = d.muted === true;
    const deafened = d.deafened === true;
    let old = states.get(user.id);
    // moving across guilds, or out of a DM call, tells the old audience
    if (old && old.channel_id !== channel.id && (old.guild_id !== channel.guild_id || old.guild_id === null)) { drop(user.id); old = undefined; }
    const same = !!old && old.channel_id === channel.id;
    // Joining a stage always starts in the audience; staying keeps the role the stage gave you.
    const suppress = channel.type === 'stage' ? (same ? old.suppress : true) : false;
    const state = {
      guild_id: channel.guild_id, channel_id: channel.id, user_id: user.id, muted, deafened,
      video: !suppress && (d.video ?? old?.video ?? false), streaming: !suppress && (d.streaming ?? old?.streaming ?? false),
      suppress, request_to_speak_at: suppress && same ? old.request_to_speak_at : null,
    };
    states.set(user.id, state);
    publish(state);
    if (old && !same) endStageIfEmpty(old.channel_id);
    if (dm && !same) {
      // the first one in starts the call and rings everyone else; anyone joining stops their own ringing
      if (!calls.has(channel.id)) { calls.set(channel.id, { ringing: new Set(), timer: null }); ring(channel.id, participantsOf(channel.id)); }
      else calls.get(channel.id).ringing.delete(user.id);
      callUpdate(channel.id);
    }
  };

  hooks.ops[5] = ({ user, d }) => {
    const { signal } = d;
    const plain = signal !== null && typeof signal === 'object' && !Array.isArray(signal);
    if (!plain || !SIGNAL_TYPES.has(signal.type) || Buffer.byteLength(JSON.stringify(signal)) >= MAX_SIGNAL_BYTES) {
      throw new HttpError(400, 'invalid_signal', 'Signal must be an offer, answer or candidate object under 16 KB.');
    }
    const me = states.get(user.id);
    const to = typeof d.to_user_id === 'string' ? states.get(d.to_user_id) : undefined;
    if (!me || !to || typeof d.channel_id !== 'string' || me.channel_id !== d.channel_id || to.channel_id !== d.channel_id) {
      throw notInChannel();
    }
    helpers.dispatch('VOICE_SIGNAL', { from_user_id: user.id, channel_id: d.channel_id, signal }, { user_ids: [to.user_id] });
  };

  hooks.onDisconnect.push((userId) => drop(String(userId)));

  hooks.ready.push((user) => {
    let guildIds;
    try { guildIds = new Set(store.listGuildsForUser(user.id).map((g) => g.id)); } catch { guildIds = new Set(); }
    return {
      voice_states: [...states.values()].filter((s) => (s.guild_id === null ? inDm(user.id, s.channel_id) : guildIds.has(s.guild_id) && visibleTo(user.id, s))).map((s) => ({ ...s })),
      calls: [...calls.keys()].filter((id) => inDm(user.id, id)).map(callShape),
      voice_statuses: [...statuses.values()].filter((s) => guildIds.has(s.guild_id) && visibleTo(user.id, s)).map((s) => ({ ...s })),
    };
  });

  hooks.guildExtras.push((guild) => ({ stage_instances: [...stages.values()].filter((s) => s.guild_id === guild.id).map((s) => ({ ...s })) }));

  hooks.routes.push({
    method: 'GET', pattern: '/api/voice/config', opts: {},
    handler: () => [200, { ice_servers: iceServers }],
  });

  const callFor = (user, id) => {
    const { channel } = helpers.channelFor(user, id);
    if (channel.type !== 'dm') throw invalidChannel();
    if (!calls.has(channel.id)) throw new HttpError(404, 'no_call', 'There is no call here.');
    return channel;
  };
  hooks.routes.push(
    {
      method: 'POST', pattern: '/api/channels/:id/call/decline', opts: { noBody: true },
      handler: ({ user, params }) => {
        const channel = callFor(user, params.id);
        if (calls.get(channel.id).ringing.delete(user.id)) callUpdate(channel.id);
        return [204];
      },
    },
    {
      method: 'POST', pattern: '/api/channels/:id/call/ring', opts: {},
      handler: ({ user, params, body }) => {
        const channel = callFor(user, params.id);
        if (states.get(user.id)?.channel_id !== channel.id) throw new HttpError(403, 'forbidden', 'Join the call to ring people.');
        if (blockedIn(user.id, channel.id)) throw new HttpError(403, 'blocked', 'You cannot call this person.');
        const everyone = participantsOf(channel.id);
        const pick = Array.isArray(body?.user_ids) ? body.user_ids.map(String).filter((id) => everyone.includes(id)) : everyone;
        ring(channel.id, pick.filter((id) => id !== user.id));
        callUpdate(channel.id);
        return [200, callShape(channel.id)];
      },
    },
  );
  // Someone added to a group DM during a call learns who is in it, so their join can reach everyone.
  // Someone sent a CHANNEL_DELETE (taken out of a group DM, or losing sight of a guild voice channel) leaves it.
  bus.on('dispatch', (ev) => {
    if (!Array.isArray(ev?.user_ids) || !ev.d?.id) return;
    if (ev.t === 'CHANNEL_CREATE' && calls.has(ev.d.id)) {
      const to = { user_ids: ev.user_ids.map(String) };
      for (const st of states.values()) if (st.channel_id === ev.d.id) helpers.dispatch('VOICE_STATE_UPDATE', { ...st }, to);
      helpers.dispatch('CALL_UPDATE', callShape(ev.d.id), to);
      return;
    }
    if (ev.t !== 'CHANNEL_DELETE') return;
    for (const uid of ev.user_ids) {
      if (states.get(String(uid))?.channel_id === ev.d.id) drop(String(uid));
      const call = calls.get(ev.d.id);
      if (call?.ringing.delete(String(uid))) callUpdate(ev.d.id);
    }
  });

  // A line saying what's happening in a voice channel: set by someone in it, or by anyone who can manage channels.
  hooks.routes.push({
    method: 'PUT', pattern: '/api/channels/:id/voice-status', opts: {},
    handler: ({ user, params, body }) => {
      const { channel, guild } = helpers.channelFor(user, params.id);
      if (channel.type !== 'voice' || !guild) throw invalidChannel();
      const raw = body?.status;
      if (raw !== null && (typeof raw !== 'string' || raw.length > MAX_STATUS)) throw new HttpError(400, 'invalid_status', `A status is text of at most ${MAX_STATUS} characters.`);
      if (states.get(user.id)?.channel_id !== channel.id && !helpers.can(user.id, guild, 'manage_channels')) {
        throw new HttpError(403, 'forbidden', 'Join the channel to set its status.');
      }
      const status = (raw ?? '').trim() || null;
      if (status && !occupied(channel.id)) throw new HttpError(400, 'channel_empty', 'A status needs someone in the channel.');
      if (status) statuses.set(channel.id, { channel_id: channel.id, guild_id: guild.id, status }); else statuses.delete(channel.id);
      statusUpdate(guild.id, channel.id, status);
      return [200, { channel_id: channel.id, status }];
    },
  });

  /* ---------- stage ---------- */

  const bodyOf = (body) => (body && typeof body === 'object' && !Array.isArray(body) ? body : {});
  const checkFlags = (b, ...keys) => { for (const k of keys) if (b[k] !== undefined && typeof b[k] !== 'boolean') throw invalidState(k); };

  // @me is registered first: the router takes the first pattern that matches, and ':userId' would match '@me' too.
  hooks.routes.push({
    method: 'PATCH', pattern: '/api/channels/:id/voice-states/@me', opts: {},
    handler: ({ user, params, body }) => {
      const { channel, guild } = helpers.channelFor(user, params.id);
      const me = states.get(user.id);
      if (!me || channel.type !== 'stage' || me.channel_id !== channel.id) throw notInChannel();
      const b = bodyOf(body);
      checkFlags(b, 'suppress', 'request_to_speak');
      if (b.suppress === false && me.suppress) helpers.requirePerm(user.id, guild, 'manage_channels');
      const next = { ...me };
      if (b.suppress === true) { next.suppress = true; next.video = false; next.streaming = false; }
      else if (b.suppress === false) { next.suppress = false; next.request_to_speak_at = null; }
      if (b.request_to_speak !== undefined) next.request_to_speak_at = next.suppress && b.request_to_speak ? (me.request_to_speak_at ?? new Date().toISOString()) : null;
      states.set(user.id, next);
      publish(next);
      return [200, { ...next }];
    },
  });

  hooks.routes.push({
    method: 'PATCH', pattern: '/api/channels/:id/voice-states/:userId', opts: {},
    handler: ({ user, params, body }) => {
      const { channel, guild } = helpers.channelFor(user, params.id);
      helpers.requirePerm(user.id, guild, 'manage_channels');
      const target = states.get(params.userId);
      if (!target || channel.type !== 'stage' || target.channel_id !== channel.id) throw notInChannel();
      const b = bodyOf(body);
      if (typeof b.suppress !== 'boolean') throw invalidState('suppress');
      const next = b.suppress
        ? { ...target, suppress: true, video: false, streaming: false }
        : { ...target, suppress: false, request_to_speak_at: null };
      states.set(target.user_id, next);
      publish(next);
      return [200, { ...next }];
    },
  });

  const stageChannel = (user, id) => {
    const { channel, guild } = helpers.channelFor(user, id);
    helpers.requirePerm(user.id, guild, 'manage_channels');
    if (channel.type !== 'stage') throw new HttpError(400, 'not_stage', 'Only stage channels host a stage.');
    return channel;
  };

  hooks.routes.push({
    method: 'PUT', pattern: '/api/channels/:id/stage', opts: {},
    handler: ({ user, params, body }) => {
      const channel = stageChannel(user, params.id);
      const raw = bodyOf(body).topic;
      const topic = typeof raw === 'string' ? raw.trim() : '';
      if (!topic || topic.length > MAX_TOPIC) throw new HttpError(400, 'invalid_topic', `Topic must be 1 to ${MAX_TOPIC} characters.`);
      const instance = { channel_id: channel.id, guild_id: channel.guild_id, topic };
      stages.set(channel.id, instance);
      stageUpdate(channel.id, channel.guild_id, topic);
      return [200, { ...instance }];
    },
  });

  hooks.routes.push({
    method: 'DELETE', pattern: '/api/channels/:id/stage', opts: { noBody: true },
    handler: ({ user, params }) => {
      const channel = stageChannel(user, params.id);
      if (stages.delete(channel.id)) stageUpdate(channel.id, channel.guild_id, null);
      return [204];
    },
  });

  // Deleted channels, deleted guilds, kicks and leaves end the affected voice sessions.
  bus.on('dispatch', (ev) => {
    try {
      const { t, d } = ev || {};
      if (!d) return;
      if (t === 'CHANNEL_DELETE' && !Array.isArray(ev.user_ids)) { // a delete sent to some people only (lost access, left a group) is handled above
        for (const s of [...states.values()]) if (s.channel_id === d.id) drop(s.user_id);
        endStageIfEmpty(d.id);
      } else if (t === 'GUILD_MEMBER_REMOVE') {
        const s = states.get(d.user?.id);
        if (s && s.guild_id === d.guild_id) drop(s.user_id);
      } else if (t === 'GUILD_DELETE') {
        for (const id of ev.user_ids ?? [...states.keys()]) { const s = states.get(id); if (s && s.guild_id === d.id) drop(id); }
        for (const [cid, st] of stages) if (st.guild_id === d.id) stages.delete(cid);
      }
    } catch { /* never break the dispatcher */ }
  });
}
