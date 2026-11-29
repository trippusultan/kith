// Bans and timeouts client (FEATURES.md 3.15.5): member actions, the Bans section of the space sheet, member tags and a locked composer while timed out.

export const DURATIONS = [[60, '60 seconds'], [300, '5 minutes'], [600, '10 minutes'], [3600, '1 hour'], [86400, '1 day'], [604800, '1 week']];
export const DELETE_WINDOWS = [[0, 'Don’t delete any messages'], [3600, 'Previous hour'], [86400, 'Previous 24 hours'], [604800, 'Previous 7 days']];

// ---- pure logic (tested in Node) ----

/** Whole seconds left until the ISO time `until`; 0 when it is missing, invalid or past. */
export function secondsLeft(until, now = Date.now()) {
  const t = typeof until === 'string' ? Date.parse(until) : NaN;
  return Number.isFinite(t) && t > now ? Math.ceil((t - now) / 1000) : 0;
}

/** "4:32", "1:02:03" or "2 days 3 h" for a number of seconds. */
export function formatLeft(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  if (s >= 86400) return `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h`;
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const r = s % 60;
  const two = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(r)}` : `${m}:${two(r)}`;
}

/** The `timeouts` object carried by a READY guild entry or GUILD_CREATE payload, or null. */
export function timeoutsEntry(d) {
  return d && d.timeouts && typeof d.timeouts === 'object' && !Array.isArray(d.timeouts) ? { ...d.timeouts } : null;
}

/** Applies a GUILD_MEMBER_UPDATE payload to a `{ userId: until }` object (returns it). */
export function applyMemberUpdate(entry, d) {
  const out = entry || {};
  if (!d || d.user_id == null || !('timeout_until' in d)) return out;
  if (d.timeout_until) out[d.user_id] = d.timeout_until; else delete out[d.user_id];
  return out;
}

/** Seconds left on `userId`'s timeout in `guildId`, given `map` of guild id -> { userId: until }. */
export function timeoutLeft(map, guildId, userId, now = Date.now()) {
  return secondsLeft(map.get(guildId)?.[userId], now);
}

// ---- install ----

export function install(app) {
  const { h } = app;
  app.loadStyle('features/bans.css');
  const me = () => app.state.me;
  const can = (perm, guild) => !!guild && !!app.can(perm, guild, me()?.id);
  const fail = (e) => app.toast(e && e.message ? e.message : 'Something went wrong.');
  const run = async (fn) => { try { await fn(); } catch (e) { fail(e); } };
  const gpath = (g) => `/api/guilds/${encodeURIComponent(g.id)}`;
  const name = (user, g) => app.displayName(user, { guild: g });

  const timeouts = new Map(); // guild id -> { user id: until }

  app.on('ready', (d) => { for (const g of d?.guilds || []) { const e = timeoutsEntry(g); if (e) timeouts.set(g.id, e); } sync(); });
  app.on('dispatch', (t, d) => {
    if (t === 'GUILD_CREATE' && d?.guild) { const e = timeoutsEntry(d); if (e) timeouts.set(d.guild.id, e); sync(); }
    else if (t === 'GUILD_MEMBER_UPDATE' && d && 'timeout_until' in d) {
      timeouts.set(d.guild_id, applyMemberUpdate(timeouts.get(d.guild_id), d));
      sync();
      if (d.guild_id === app.state.guildId) app.rerender('members');
    } else if (t === 'GUILD_DELETE' && d) { timeouts.delete(d.id); }
  });
  app.on('logout', () => { timeouts.clear(); sync(); });
  app.on('channel-selected', () => sync());

  // ---- composer lock while timed out ----
  const note = h('p', { class: 'bans-note', hidden: true });
  const countdown = h('time', { class: 'bans-left' });
  note.append('You are timed out and cannot send messages. ', countdown);
  let locked = false;
  let tick = null;
  const left = (gid, uid) => timeoutLeft(timeouts, gid, uid);
  function sync() {
    const input = app.composer?.input; const form = app.composer?.form;
    if (!input || !form) return;
    if (!note.isConnected) form.prepend(note);
    const gid = app.state.channels.get(app.state.channelId)?.guild_id;
    const sec = gid && me() ? left(gid, me().id) : 0;
    const send = form.querySelector('button[type="submit"]');
    if (sec > 0) {
      locked = true;
      input.disabled = true;
      if (send) send.disabled = true;
      note.hidden = false;
      countdown.textContent = formatLeft(sec);
      if (!tick) tick = setInterval(sync, 1000);
    } else {
      if (locked) { locked = false; input.disabled = false; if (send) send.disabled = false; note.hidden = true; if (gid) app.rerender('all'); }
      if (tick) { clearInterval(tick); tick = null; }
    }
  }

  // ---- member decorator and actions ----
  app.addMemberDecorator?.((member, li, guild) => {
    const sec = left(guild.id, member.user.id);
    if (sec > 0) li.append(h('span', { class: 'tag bans-tag', title: `Timed out, ${formatLeft(sec)} left` }, 'timed out'));
  });
  const targetable = (m, g) => m.user.id !== me()?.id && m.user.id !== g.owner_id;

  app.addMemberAction({
    id: 'ban', label: 'Ban…', danger: true, when: (m, g) => targetable(m, g) && can('ban_members', g),
    run: (m, g) => app.dialog({
      title: `Ban ${name(m.user, g)}`, text: 'They leave the space and cannot rejoin with an invite until you lift the ban.', submitLabel: 'Ban', danger: true,
      fields: [
        { name: 'reason', label: 'Reason (optional)', maxlength: 200 },
        { name: 'window', label: 'Delete their recent messages', type: 'select', options: DELETE_WINDOWS.map(([v, label]) => ({ value: String(v), label })) },
      ],
      onSubmit: async ({ reason, window }) => { await app.request('PUT', `${gpath(g)}/bans/${encodeURIComponent(m.user.id)}`, { reason, delete_message_seconds: Number(window) }); },
    }),
  });
  app.addMemberAction({
    id: 'timeout', label: 'Time out…', when: (m, g) => targetable(m, g) && can('moderate_members', g),
    run: (m, g) => app.dialog({
      title: `Time out ${name(m.user, g)}`, text: 'They can read but not send messages, react or start threads.', submitLabel: 'Time out',
      fields: [{ name: 'seconds', label: 'For how long', type: 'select', options: DURATIONS.map(([v, label]) => ({ value: String(v), label })), value: '600' }],
      onSubmit: async ({ seconds }) => { await app.request('PUT', `${gpath(g)}/members/${encodeURIComponent(m.user.id)}/timeout`, { seconds: Number(seconds) }); },
    }),
  });
  app.addMemberAction({
    id: 'untimeout', label: 'Remove time out', when: (m, g) => targetable(m, g) && can('moderate_members', g) && left(g.id, m.user.id) > 0,
    run: (m, g) => run(() => app.request('DELETE', `${gpath(g)}/members/${encodeURIComponent(m.user.id)}/timeout`)),
  });

  // ---- the Bans section of the space sheet ----
  app.addGuildMenuItem({ id: 'bans', label: 'Bans', when: (g) => can('ban_members', g), run: (g) => app.openSettings('space', { guild: g }, 'bans', document.querySelector('.guild-name')) });

  function renderBans(body, ctx) {
    const g = ctx.guild;
    body.replaceChildren(app.ruled('rows', 'Loading bans'));
    const by = (id) => {
      const m = (app.state.guilds.get(g.id)?.members || []).find((x) => x.user.id === id);
      return m ? name(m.user, g) : null;
    };
    const day = (iso) => new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }).toLowerCase();
    const draw = (list) => {
      if (!ctx.alive()) return;
      body.replaceChildren(list.length === 0
        ? app.ghostList({
          cls: 'st-ghost', rows: [['someone who would not stop', 'ban'], ['a stranger with spam links', 'ban']],
          note: 'Nobody is banned. A ban removes someone and stops every invite from letting them back in, until you lift it.',
        })
        : h('ul', { class: 'st-list bans-list', 'aria-label': 'Banned people' }, list.map((b) => {
          const who = b.user?.username || 'Unknown user';
          const lift = h('button', {
            class: 'st-word', type: 'button', 'aria-label': `Unban ${who}`,
            onclick: () => run(async () => {
              lift.disabled = true;
              try { await app.request('DELETE', `${gpath(g)}/bans/${encodeURIComponent(b.user.id)}`); } catch (e) { lift.disabled = false; throw e; }
              list = list.filter((x) => x !== b);
              draw(list);
              app.toast(`Lifted the ban on ${who}.`);
            }),
          }, 'lift ban');
          const meta = [by(b.moderator_id) ? `banned by ${by(b.moderator_id)}` : 'banned', b.created_at ? day(b.created_at) : null].filter(Boolean).join(' · ');
          return h('li', { class: 'st-row bans-row' },
            h('div', { class: 'st-row-main bans-who' },
              h('strong', { class: 'st-row-title' }, who),
              h('span', { class: 'bans-reason' + (b.reason ? '' : ' is-none') }, b.reason ? `“${b.reason}”` : 'no reason given'),
              h('span', { class: 'st-row-meta bans-meta' }, meta)),
            h('div', { class: 'st-row-acts' }, lift));
        })));
    };
    app.request('GET', `${gpath(g)}/bans`).then(draw, (e) => { if (ctx.alive()) body.replaceChildren(h('p', { class: 'st-err', role: 'alert' }, e && e.message ? e.message : 'Could not load the bans.')); });
  }

  app.addSettingsSection({
    id: 'bans', scope: 'space', label: 'Bans', group: 'people', order: 40,
    lede: 'People who cannot come back until the ban is lifted. Lifting a ban does not invite them; it only lets an invite work again.',
    when: (ctx) => can('ban_members', ctx.guild), render: renderBans,
  });
}
