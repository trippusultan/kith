// Mute and notification level for guilds and channels (FEATURES.md 3.15.2). Provides isMuted(target) and notifyLevel(channel).

export const LEVEL_LABELS = [
  { value: 'all', label: 'All messages' },
  { value: 'mentions', label: 'Only mentions' },
  { value: 'none', label: 'Nothing' },
];

const isDefault = (s) => !s.muted && s.level === 'all';

/** Folds a NOTIFY_SETTINGS_UPDATE / READY entry into a Map of target id -> setting; defaults are dropped. */
export function applySetting(map, s) {
  if (!s || s.target_id == null) return map;
  const id = String(s.target_id);
  const next = { kind: s.kind, muted: !!s.muted, level: ['all', 'mentions', 'none'].includes(s.level) ? s.level : 'all' };
  if (isDefault(next)) map.delete(id); else map.set(id, next);
  return map;
}

// A guild has no guild_id key; every channel has one (null for DMs).
const isChannel = (t) => !!t && typeof t === 'object' && 'guild_id' in t;

/** A channel is muted if it or its guild is; a guild if it is. `target` is a channel or guild object. */
export function mutedIn(map, target) {
  if (!target || typeof target !== 'object') return false;
  if (map.get(String(target.id))?.muted) return true;
  return isChannel(target) && target.guild_id != null && !!map.get(String(target.guild_id))?.muted;
}

/** The channel's own level, else its guild's, else 'all'. */
export function levelIn(map, channel) {
  if (!channel || typeof channel !== 'object') return 'all';
  return map.get(String(channel.id))?.level || (channel.guild_id != null && map.get(String(channel.guild_id))?.level) || 'all';
}

/** Style rules dimming the given channel ids; ids go through the supplied escaper so odd ids cannot break out of the selector. */
export function dimRules(ids, esc) {
  return ids.map((id) => `.chan-item[data-channel-id="${esc(String(id))}"] > .chan { opacity: .5; }`).join('\n');
}

export function install(app) {
  app.loadStyle('features/notifysettings.css');
  const settings = new Map();
  const style = document.createElement('style');
  style.setAttribute('data-notifysettings', '');
  document.head.append(style);
  const esc = (v) => (globalThis.CSS?.escape ? CSS.escape(v) : v.replace(/[^\w-]/g, ''));

  const mutedIds = () => {
    const ids = [];
    for (const g of app.state.guilds.values()) {
      const gm = !!settings.get(String(g.id))?.muted;
      for (const c of g.channels || []) if (gm || settings.get(String(c.id))?.muted) ids.push(c.id);
    }
    for (const c of app.state.channels.values()) if (c.guild_id == null && settings.get(String(c.id))?.muted) ids.push(c.id);
    return ids;
  };
  const refresh = () => { style.textContent = dimRules(mutedIds(), esc); app.rerender('rail'); app.rerender('side'); };

  const resolve = (t) => (typeof t === 'string' || typeof t === 'number'
    ? app.state.channels.get(String(t)) || app.state.guilds.get(String(t)) || { id: String(t) } : t);
  app.provide('isMuted', (target) => mutedIn(settings, resolve(target)));
  app.provide('notifyLevel', (channel) => levelIn(settings, resolve(channel)));

  const save = (target, kind, patch) => {
    const cur = settings.get(String(target.id)) || { muted: false, level: 'all' };
    const next = { kind, muted: cur.muted, level: cur.level, ...patch };
    const p = isDefault(next) ? app.request('DELETE', `/api/users/@me/notify/${encodeURIComponent(target.id)}`)
      : app.request('PUT', `/api/users/@me/notify/${encodeURIComponent(target.id)}`, next);
    return p.catch((e) => { if (!e || !e.toasted) app.toast((e && e.message) || 'Could not save the notification setting.'); });
  };
  const LEVEL_HINTS = { all: 'Every new message pings you.', mentions: 'Only messages that name you or your roles.', none: 'Nothing pings you. Unread marks still show.' };
  const askLevel = async (target, kind, title) => {
    const r = await app.dialog({
      kicker: 'notifications · ' + (kind === 'channel' ? '#' + target.name : target.name), tile: 'bell', title, submitLabel: 'Save',
      fields: [{
        name: 'level', label: 'Notify me about', type: 'choice', style: 'rows',
        options: LEVEL_LABELS.map((o) => ({ ...o, hint: LEVEL_HINTS[o.value] })), value: settings.get(String(target.id))?.level || 'all',
      }],
    });
    if (r) save(target, kind, { level: r.level });
  };

  const items = (kind, noun) => {
    const own = (t) => !!settings.get(String(t.id))?.muted;
    return [
      { id: `${kind}-mute`, label: 'Mute', when: (t) => !own(t), run: (t) => save(t, kind, { muted: true }) },
      { id: `${kind}-unmute`, label: 'Unmute', when: (t) => own(t), run: (t) => save(t, kind, { muted: false }) },
      { id: `${kind}-notify`, label: 'Notifications…', when: () => true, run: (t) => askLevel(t, kind, `Notifications for ${noun === 'channel' ? '#' + t.name : t.name}`) },
    ];
  };
  for (const it of items('guild', 'guild')) app.addGuildMenuItem({ ...it, id: 'ns-' + it.id });
  for (const it of items('channel', 'channel')) app.addChannelMenuItem({ ...it, id: 'ns-' + it.id });

  app.on('ready', (d) => {
    settings.clear();
    for (const s of (d && d.notify_settings) || []) applySetting(settings, s);
    refresh();
  });
  app.on('dispatch', (t, d) => {
    if (t === 'NOTIFY_SETTINGS_UPDATE') { applySetting(settings, d); refresh(); } else if (t === 'CHANNEL_CREATE' || t === 'GUILD_CREATE') {
      if (settings.size) style.textContent = dimRules(mutedIds(), esc);
    }
  });
  app.on('logout', () => { settings.clear(); style.textContent = ''; });
}
