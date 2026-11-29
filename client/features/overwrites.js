// Private channels client (FEATURES.md 3.16.1): the Permissions section of the channel settings sheet, make private/public,
// lock marks, send lock.

export const CHANNEL_PERMS = [
  ['view_channel', 'View channel', 'See the channel and read it'],
  ['send_messages', 'Send messages', 'Write in the channel'],
];
const KEYS = CHANNEL_PERMS.map((p) => p[0]);

// ---- pure logic (tested in Node) ----

const list = (v) => (Array.isArray(v) ? v : []);

/** The overwrites of `channel` out of an array (already for that channel) or a map keyed by channel id; threads use their parent's. */
export function overwritesFor(channel, overwrites) {
  if (Array.isArray(overwrites)) return overwrites;
  if (!overwrites || !channel) return [];
  const id = channel.type === 'thread' && channel.parent_id ? channel.parent_id : channel.id;
  return list(overwrites instanceof Map ? overwrites.get(id) : overwrites[id]);
}

/**
 * { view_channel, send_messages } for `userId`. Order: everyone deny, everyone allow, roles' denies, roles' allows,
 * member deny, member allow. The guild owner is always allowed. `memberRoles` is `{ [userId]: [roleId] }` or the user's role ids.
 */
export function effectivePerms(channel, guild, userId, overwrites, memberRoles) {
  const out = { view_channel: true, send_messages: true };
  if (!channel || (guild && guild.owner_id === userId)) return out;
  const rows = overwritesFor(channel, overwrites);
  if (!rows.length) return out;
  const mine = new Set(Array.isArray(memberRoles) ? memberRoles : list(memberRoles?.[userId]));
  const every = rows.find((o) => o.type === 'everyone');
  const roles = rows.filter((o) => o.type === 'role' && mine.has(o.target_id));
  const me = rows.find((o) => o.type === 'member' && o.target_id === userId);
  for (const p of KEYS) {
    let ok = true;
    if (list(every?.deny).includes(p)) ok = false;
    if (list(every?.allow).includes(p)) ok = true;
    if (roles.some((o) => list(o.deny).includes(p))) ok = false;
    if (roles.some((o) => list(o.allow).includes(p))) ok = true;
    if (list(me?.deny).includes(p)) ok = false;
    if (list(me?.allow).includes(p)) ok = true;
    out[p] = ok;
  }
  return out;
}

/** 'allow' | 'deny' | 'inherit' for one permission of one overwrite. */
export function choiceOf(overwrite, perm) {
  if (list(overwrite?.allow).includes(perm)) return 'allow';
  if (list(overwrite?.deny).includes(perm)) return 'deny';
  return 'inherit';
}

/** New { allow, deny } after setting `perm` to `choice` ('allow' | 'inherit' | 'deny'). */
export function withChoice(overwrite, perm, choice) {
  const allow = list(overwrite?.allow).filter((p) => p !== perm);
  const deny = list(overwrite?.deny).filter((p) => p !== perm);
  if (choice === 'allow') allow.push(perm);
  else if (choice === 'deny') deny.push(perm);
  return { allow, deny };
}

/** Is the channel hidden from everyone (the lock mark)? */
export function isPrivate(channel, overwrites) {
  if (!channel || channel.type === 'thread') return false;
  const every = overwritesFor(channel, overwrites).find((o) => o.type === 'everyone');
  return list(every?.deny).includes('view_channel');
}

/** Targets shown in the editor, in order: everyone, roles (by position), members (by name). */
export function editorRows(guild, rows, roles, nameOf) {
  const byId = new Map(list(roles).map((r) => [r.id, r]));
  const every = { type: 'everyone', target_id: guild.id, name: '@everyone', overwrite: rows.find((o) => o.type === 'everyone') || null };
  const rs = rows.filter((o) => o.type === 'role').map((o) => ({ type: 'role', target_id: o.target_id, name: byId.get(o.target_id)?.name || 'Deleted role', position: byId.get(o.target_id)?.position ?? -1, overwrite: o }))
    .sort((a, b) => b.position - a.position || a.name.localeCompare(b.name));
  const ms = rows.filter((o) => o.type === 'member').map((o) => ({ type: 'member', target_id: o.target_id, name: nameOf(o.target_id), overwrite: o }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return [every, ...rs, ...ms];
}

// ---- install ----

const LOCK_PATH = 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12v9H6z';
const LOCK_REASON = 'You do not have permission to send messages here.';

export function install(app) {
  const { h } = app;
  app.loadStyle('features/overwrites.css');
  app.addIcon('lock', LOCK_PATH);

  const ow = new Map(); // channel id -> [overwrite]
  const roleData = new Map(); // guild id -> { roles, member_roles }
  const me = () => app.state.me;
  const run = async (fn) => { try { await fn(); } catch (e) { app.toast(e && e.message ? e.message : 'Something went wrong.'); } };
  const cpath = (c) => `/api/channels/${encodeURIComponent(c.id)}`;
  const guildOf = (c) => (c ? app.state.guilds.get(c.guild_id) : null);
  const canManage = (g) => !!g && app.can('manage_channels', g, me()?.id);
  const rolesOf = (gid) => roleData.get(gid) || { roles: [], member_roles: {} };

  const storeGuild = (g) => {
    if (!g || typeof g !== 'object') return;
    if (g.overwrites && typeof g.overwrites === 'object') {
      for (const [cid, rows] of Object.entries(g.overwrites)) ow.set(cid, list(rows));
    }
    if (Array.isArray(g.roles)) roleData.set(g.id, { roles: g.roles, member_roles: g.member_roles && typeof g.member_roles === 'object' ? g.member_roles : {} });
  };

  const sendOk = (c) => {
    if (!c || c.guild_id == null) return true;
    const g = guildOf(c);
    if (!g) return true;
    return effectivePerms(c, g, me()?.id, ow, rolesOf(g.id).member_roles).send_messages;
  };
  const updateLock = () => { app.setComposerLock('overwrites', sendOk(app.state.channels.get(app.state.channelId)) ? null : LOCK_REASON); };

  // ---- lock marks on channel rows (the core has no channel decorator, so rows are marked after each render) ----
  const mark = (root) => {
    for (const li of root.querySelectorAll?.('.chan-item[data-channel-id]') || []) {
      const c = app.state.channels.get(li.getAttribute('data-channel-id'));
      const btn = li.querySelector('.chan');
      if (!c || !btn) continue;
      const has = btn.querySelector('.ow-lock');
      if (isPrivate(c, ow)) {
        if (!has) btn.append(h('span', { class: 'ow-lock', title: 'Private channel' }, app.icon('lock'), h('span', { class: 'ow-sr' }, 'Private channel')));
      } else has?.remove();
    }
  };
  let watching = null;
  const watch = () => {
    const side = document.querySelector('aside.side');
    if (!side || watching === side) return;
    watching?.__owObserver?.disconnect();
    watching = side;
    const obs = new MutationObserver(() => { obs.disconnect(); try { mark(side); } finally { obs.observe(side, { childList: true, subtree: true }); } });
    side.__owObserver = obs;
    mark(side);
    obs.observe(side, { childList: true, subtree: true });
  };
  const refresh = () => { watch(); const side = watching; if (side) mark(side); updateLock(); editor?.draw(); };

  // ---- events ----
  app.on('ready', (d) => { ow.clear(); roleData.clear(); for (const g of d?.guilds || []) storeGuild(g); refresh(); });
  app.on('dispatch', (t, d) => {
    if (!d) return;
    if (t === 'GUILD_CREATE' && d.guild) { storeGuild({ ...d, id: d.guild.id }); refresh(); }
    else if (t === 'CHANNEL_OVERWRITES_UPDATE') { ow.set(d.channel_id, list(d.overwrites)); app.rerender('side'); refresh(); }
    else if (t === 'GUILD_ROLES_UPDATE') { roleData.set(d.guild_id, { roles: list(d.roles), member_roles: d.member_roles || {} }); refresh(); }
    else if (t === 'CHANNEL_DELETE') ow.delete(d.id);
    else if (t === 'GUILD_DELETE') roleData.delete(d.id);
  });
  const reset = () => { ow.clear(); roleData.clear(); app.setComposerLock('overwrites', null); };
  app.on('logout', reset);
  app.on('channel-selected', () => { updateLock(); watch(); });
  app.on('guild-selected', () => queueMicrotask(refresh));

  // ---- channel menu ----
  const isGuildChannel = (c) => !!c && c.guild_id != null && c.type !== 'thread' && c.type !== 'dm';
  const put = (c, target, body) => app.request('PUT', `${cpath(c)}/overwrites/${encodeURIComponent(target)}`, body);
  const rowOf = (c, target) => list(ow.get(c.id)).find((o) => o.target_id === target) || null;
  const store = (c, saved) => { ow.set(c.id, list(ow.get(c.id)).filter((o) => o.target_id !== saved.target_id).concat(saved)); };

  const makePrivate = (c, g) => run(async () => {
    const every = rowOf(c, g.id);
    // The caller is let in first so they never lose the channel they are hiding.
    if (me()?.id !== g.owner_id) store(c, await put(c, me().id, { type: 'member', ...withChoice(rowOf(c, me().id), 'view_channel', 'allow') }));
    store(c, await put(c, g.id, { type: 'everyone', ...withChoice(every, 'view_channel', 'deny') }));
    app.toast('Channel is now private.'); refresh();
  });
  const makePublic = (c, g) => run(async () => {
    const next = withChoice(rowOf(c, g.id), 'view_channel', 'inherit');
    if (!next.allow.length && !next.deny.length) {
      await app.request('DELETE', `${cpath(c)}/overwrites/${encodeURIComponent(g.id)}`);
      ow.set(c.id, list(ow.get(c.id)).filter((o) => o.target_id !== g.id));
    } else store(c, await put(c, g.id, { type: 'everyone', ...next }));
    app.toast('Channel is now public.'); refresh();
  });

  app.addChannelMenuItem({ id: 'ow-permissions', label: 'Permissions…', when: (c, g) => isGuildChannel(c) && canManage(g), run: (c, g) => app.openSettings('channel', { guild: g, channel: c }, 'permissions') });
  app.addChannelMenuItem({ id: 'ow-private', label: 'Make private', when: (c, g) => isGuildChannel(c) && canManage(g) && !isPrivate(c, ow), run: makePrivate });
  app.addChannelMenuItem({ id: 'ow-public', label: 'Make public', when: (c, g) => isGuildChannel(c) && canManage(g) && isPrivate(c, ow), run: makePublic });

  // ---- the Permissions section of the channel sheet ----
  // Allow and deny are decisions; inherit is the absence of one, so it is drawn dashed: nothing has been made here yet.
  let editor = null; // { cid, draw } while the section is showing
  let seq = 0;

  function renderPermissions(body, ctx) {
    const channel = ctx.channel; const guild = ctx.guild;
    let selected = guild.id;
    const uid = 'ow' + (++seq);
    const nameOf = (id) => { const m = guild.members?.find?.((x) => x.user.id === id); return m ? app.displayName(m.user, { guild }) : 'Former member'; };
    const rec = { cid: channel.id, draw: () => draw() };
    editor = rec;
    ctx.cleanup(() => { if (editor === rec) editor = null; });

    const save = (row, patch) => run(async () => {
      store(channel, await put(channel, row.target_id, { type: row.type, allow: patch.allow, deny: patch.deny }));
      refresh();
    });
    const remove = (row) => run(async () => {
      await app.request('DELETE', `${cpath(channel)}/overwrites/${encodeURIComponent(row.target_id)}`);
      ow.set(channel.id, list(ow.get(channel.id)).filter((o) => o.target_id !== row.target_id));
      selected = guild.id; refresh();
    });
    const add = (type, target) => run(async () => {
      store(channel, await put(channel, target, { type, allow: [], deny: [] }));
      selected = target; refresh();
    });

    function draw() {
      if (editor !== rec || !ctx.alive()) return;
      const c = app.state.channels.get(channel.id) || channel;
      const rows = editorRows(guild, list(ow.get(c.id)), rolesOf(guild.id).roles, nameOf);
      if (!rows.some((r) => r.target_id === selected)) selected = guild.id;
      const cur = rows.find((r) => r.target_id === selected);
      const priv = isPrivate(c, ow);

      const privacy = h('div', { class: 'ow-privacy' + (priv ? ' is-private' : '') },
        h('span', { class: 'ow-privacy-icon', 'aria-hidden': 'true' }, app.icon(priv ? 'lock' : 'hash')),
        h('p', { class: 'ow-privacy-text' }, h('strong', null, priv ? 'Private.' : 'Public.'),
          priv ? ' Only the roles and people allowed below can see it.' : ' Everyone in the space can see it.'),
        h('button', { class: 'st-word ow-privacy-act', type: 'button', onclick: () => (priv ? makePublic(c, guild) : makePrivate(c, guild)) }, priv ? 'make public' : 'make private'));

      const targets = h('ul', { class: 'ow-targets', 'aria-label': 'Roles and members' }, rows.map((r) => h('li', null,
        h('button', {
          class: 'ow-target' + (r.target_id === selected ? ' on' : ''), type: 'button', 'aria-pressed': r.target_id === selected ? 'true' : 'false', 'data-target': r.target_id,
          onclick: () => { selected = r.target_id; draw(); },
        }, h('span', { class: 'ow-target-name' }, r.name), h('span', { class: 'ow-kind' }, r.type === 'everyone' ? 'all' : r.type)))));

      const roleOptions = rolesOf(guild.id).roles.filter((r) => !rows.some((x) => x.target_id === r.id));
      const roleSel = h('select', { 'aria-label': 'Role to add', class: 'st-input ow-select' }, h('option', { value: '' }, 'add a role…'), roleOptions.map((r) => h('option', { value: r.id }, r.name)));
      roleSel.addEventListener('change', () => { if (roleSel.value) add('role', roleSel.value); });
      const nameIn = h('input', { type: 'text', class: 'st-input ow-name', 'aria-label': 'Member to add', placeholder: 'add a member by name', maxlength: 64, list: uid + '-members', autocomplete: 'off' });
      const datalist = h('datalist', { id: uid + '-members' }, (guild.members || []).map((m) => h('option', { value: m.user.username })));
      const addMember = () => {
        const want = nameIn.value.trim().toLowerCase();
        const m = (guild.members || []).find((x) => x.user.username.toLowerCase() === want);
        if (!m) { app.toast('No member with that name.'); nameIn.focus(); return; }
        nameIn.value = '';
        add('member', m.user.id);
      };
      nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addMember(); } });
      const adders = h('div', { class: 'ow-add' },
        roleOptions.length ? h('span', { class: 'select' }, roleSel) : null,
        h('div', { class: 'ow-add-member' }, nameIn, h('button', { class: 'st-word', type: 'button', onclick: addMember }, 'add'), datalist));

      const sets = h('div', { class: 'ow-perms' }, CHANNEL_PERMS.map(([perm, title, hint]) => {
        const val = choiceOf(cur.overwrite, perm);
        return h('fieldset', { class: 'ow-perm', 'data-perm': perm }, h('legend', null, title), h('p', { class: 'ow-hint' }, hint),
          h('div', { class: 'ow-seg' }, [['allow', 'Allow'], ['inherit', 'Inherit'], ['deny', 'Deny']].map(([v, label]) => {
            const input = h('input', { type: 'radio', name: `${uid}-${perm}`, value: v, onchange: () => save(cur, withChoice(cur.overwrite, perm, v)) });
            input.checked = val === v;
            return h('label', { class: 'ow-choice ow-' + v }, input, h('span', null, label));
          })));
      }));
      const removeBtn = cur.type !== 'everyone' ? h('button', { class: 'st-word danger ow-remove', type: 'button', onclick: () => remove(cur) }, `remove ${cur.name} from this channel`) : null;
      const focusKey = document.activeElement?.closest?.('.ow-target') ? selected : null;
      body.replaceChildren(privacy,
        h('div', { class: 'ow-grid' },
          h('div', { class: 'ow-col' }, h('h3', { class: 'st-sub' }, 'who'), targets, adders),
          h('div', { class: 'ow-col' }, h('h3', { class: 'st-sub' }, 'what ' + (cur.type === 'everyone' ? 'everyone' : cur.name) + ' may do'), sets, removeBtn)));
      if (focusKey) body.querySelector('.ow-target.on')?.focus();
    }
    draw();
  }

  app.addSettingsSection({
    id: 'permissions', scope: 'channel', label: 'Permissions', group: 'the channel', order: 20,
    lede: 'Who may see this channel and write in it. A choice applies at once; inherit falls through to everyone, then roles, then the member.',
    when: (ctx) => isGuildChannel(ctx.channel) && canManage(ctx.guild), render: renderPermissions,
  });

  watch();
}
