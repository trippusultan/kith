// Moderation client (FEATURES.md 3.5): permission resolver, role colours, guild/channel/member menus, and the Roles and
// danger-zone sections of the settings sheets (client/settings.js).

export const PERMS = [
  ['manage_guild', 'Manage space', 'Rename the space and change its settings'],
  ['manage_channels', 'Manage channels', 'Create, rename and delete channels'],
  ['manage_messages', 'Manage messages', 'Delete other people’s messages and pin'],
  ['manage_roles', 'Manage roles', 'Create roles and assign them (owner only)'],
  ['manage_emojis', 'Manage emoji', 'Add and remove custom emoji'],
  ['kick_members', 'Kick members', 'Remove members from the space'],
  ['ban_members', 'Ban members', 'Ban members and lift bans'],
  ['moderate_members', 'Time out members', 'Stop a member from talking for a while'],
  ['view_audit_log', 'View audit log', 'See who changed what in the space'],
  ['manage_webhooks', 'Manage webhooks', 'Create and delete webhooks and channel follows'],
  ['manage_events', 'Manage events', 'Create, edit and cancel scheduled events'],
  ['manage_threads', 'Manage threads', 'Edit and delete forum posts and threads'],
];
// How the role editor groups the permissions above.
const PERM_GROUPS = [
  ['the space', ['manage_guild', 'manage_channels', 'manage_roles', 'manage_emojis', 'manage_webhooks', 'manage_events', 'view_audit_log']],
  ['people', ['kick_members', 'ban_members', 'moderate_members']],
  ['messages', ['manage_messages', 'manage_threads']],
];

// ---- pure logic (tested in Node) ----

/** Accessible name of a permission checkbox: the permission's title, so a screen reader never says just "on". */
export function permName(key) {
  return PERMS.find((p) => p[0] === key)?.[1] || String(key);
}

/** Does `userId` hold `perm` in `guild`, given `entry = { roles, member_roles }` (owner always does)? */
export function hasPermission(entry, guild, userId, perm) {
  if (!guild) return false;
  if (guild.owner_id === userId) return true;
  if (!entry) return false;
  const mine = new Set(entry.member_roles?.[userId] || []);
  return (entry.roles || []).some((r) => mine.has(r.id) && Array.isArray(r.permissions) && r.permissions.includes(perm));
}

/** Colour of the highest-position coloured role the user holds, or null. */
export function roleColor(entry, userId) {
  if (!entry) return null;
  const mine = new Set(entry.member_roles?.[userId] || []);
  let best = null;
  for (const r of entry.roles || []) if (mine.has(r.id) && r.color && (!best || r.position > best.position)) best = r;
  return best ? best.color : null;
}

/** Roles state from a READY guild entry or a GUILD_CREATE / GUILD_ROLES_UPDATE payload; null when it carries none. */
export function rolesEntry(d) {
  return d && Array.isArray(d.roles) ? { roles: d.roles, member_roles: d.member_roles && typeof d.member_roles === 'object' ? d.member_roles : {} } : null;
}

// ---- install ----

export function install(app) {
  const { h } = app;
  app.loadStyle('features/moderation.css');
  const data = new Map(); // guild id -> { roles, member_roles }
  const me = () => app.state.me;
  const entryOf = (gid) => data.get(gid) || rolesEntry(app.state.guilds.get(gid));
  const can = (perm, guild) => !!guild && hasPermission(entryOf(guild.id), guild, me()?.id, perm);
  const rolesOf = (gid) => entryOf(gid)?.roles || [];
  const fail = (e) => app.toast(e && e.message ? e.message : 'Something went wrong.');
  const run = async (fn) => { try { await fn(); } catch (e) { fail(e); } };

  app.setPermissionResolver((perm, guild, userId) => hasPermission(entryOf(guild.id), guild, userId, perm));
  app.setNameColor((user, guild) => (guild ? roleColor(entryOf(guild.id), user.id) : null));

  const store = (gid, d) => {
    const e = rolesEntry(d);
    if (e) data.set(gid, e);
  };
  app.on('ready', (d) => { for (const g of d?.guilds || []) store(g.id, g); app.rerender('all'); });
  app.on('dispatch', (t, d) => {
    if (t === 'GUILD_CREATE' && d?.guild) { store(d.guild.id, d); app.rerender('all'); }
    else if (t === 'GUILD_ROLES_UPDATE' && d) { store(d.guild_id, d); app.rerender('all'); }
    else if (t === 'GUILD_MEMBER_REMOVE' && d?.user) {
      const e = data.get(d.guild_id);
      if (e) delete e.member_roles[d.user.id];
    } else if (t === 'GUILD_DELETE' && d) { data.delete(d.id); }
  });
  app.on('logout', () => data.clear());

  // ---- guild menu ----
  const gpath = (g) => `/api/guilds/${encodeURIComponent(g.id)}`;
  app.addGuildMenuItem({
    id: 'rename-guild', label: 'Rename space', when: (g) => can('manage_guild', g),
    run: (g) => app.dialog({
      kicker: 'space · ' + g.name, tile: 'edit', title: 'Rename space', submitLabel: 'Save',
      text: 'Everyone in the space sees the new name.',
      fields: [{ name: 'name', label: 'Space name', value: g.name, maxlength: 100 }],
      onSubmit: async ({ name }) => { app.upsertGuild(await app.request('PATCH', gpath(g), { name })); },
    }),
  });
  app.addGuildMenuItem({ id: 'roles', label: 'Roles…', when: (g) => can('manage_roles', g), run: (g) => app.openSettings('space', { guild: g }, 'roles', document.querySelector('.guild-name')) });
  app.addGuildMenuItem({
    id: 'leave-guild', label: 'Leave space', danger: true, when: (g) => g.owner_id !== me()?.id,
    run: (g) => run(async () => {
      if (!await app.confirm({ kicker: 'space · ' + g.name, tile: 'leave', title: `Leave ${g.name}?`, text: 'You can only rejoin with a new invite.', confirmLabel: 'Leave', danger: true })) return;
      await app.request('DELETE', gpath(g) + '/members/@me');
      app.removeGuild(g.id);
    }),
  });
  app.addGuildMenuItem({
    id: 'delete-guild', label: 'Delete space', danger: true, when: (g) => g.owner_id === me()?.id,
    run: (g) => run(async () => {
      if (!await app.confirm({ kicker: 'delete the space', tile: 'trash', title: `Delete ${g.name}?`, text: 'Every channel and message in it is deleted for everyone. This cannot be undone.', confirmLabel: 'Delete space', danger: true })) return;
      await app.request('DELETE', gpath(g));
      app.removeGuild(g.id);
    }),
  });

  // ---- channel menu ----
  const cpath = (c) => `/api/channels/${encodeURIComponent(c.id)}`;
  const label = (c) => (c.type === 'thread' ? 'thread' : 'channel');
  app.addChannelMenuItem({
    id: 'rename-channel', label: 'Rename', when: (c, g) => !!g && can('manage_channels', g),
    run: (c) => app.dialog({
      kicker: label(c) + ' · #' + c.name, tile: 'edit', title: `Rename ${label(c)}`, submitLabel: 'Save', fields: [{ name: 'name', label: 'Name', value: c.name, maxlength: 100 }],
      onSubmit: async ({ name }) => { app.upsertChannel(await app.request('PATCH', cpath(c), { name })); },
    }),
  });
  app.addChannelMenuItem({
    id: 'delete-channel', label: 'Delete', danger: true, when: (c, g) => !!g && can('manage_channels', g),
    run: (c) => run(async () => {
      if (!await app.confirm({ kicker: 'delete the ' + label(c), tile: 'trash', title: `Delete #${c.name}?`, text: 'Its messages are deleted for everyone. This cannot be undone.', confirmLabel: 'Delete ' + label(c), danger: true })) return;
      await app.request('DELETE', cpath(c));
      app.removeChannel(c.id);
    }),
  });

  // ---- member actions ----
  app.addMemberAction({
    id: 'kick', label: 'Kick', danger: true,
    when: (m, g) => m.user.id !== me()?.id && m.user.id !== g.owner_id && can('kick_members', g),
    run: (m, g) => run(async () => {
      if (!await app.confirm({ title: `Kick ${app.displayName(m.user, { guild: g })}?`, text: 'They can rejoin with a new invite.', confirmLabel: 'Kick', danger: true })) return;
      await app.request('DELETE', `${gpath(g)}/members/${encodeURIComponent(m.user.id)}`);
    }),
  });
  app.addMemberAction({
    id: 'member-roles', label: 'Roles…', when: (m, g) => can('manage_roles', g) && rolesOf(g.id).length > 0,
    run: (m, g) => memberRoles(m, g),
  });

  function memberRoles(m, g) {
    const iAmOwner = g.owner_id === me()?.id;
    return app.dialog({
      title: `Roles for ${app.displayName(m.user, { guild: g })}`, submitLabel: false, cancelLabel: 'Done',
      content: (box) => {
        const draw = () => {
          const held = new Set(entryOf(g.id)?.member_roles?.[m.user.id] || []);
          const roles = rolesOf(g.id);
          box.replaceChildren(roles.length === 0 ? h('p', { class: 'mod-empty' }, 'This space has no roles yet.') : h('ul', { class: 'mod-checks' }, roles.map((r) => {
            const locked = !iAmOwner && r.permissions.includes('manage_roles');
            const box_ = h('input', {
              type: 'checkbox', 'aria-label': r.name, disabled: locked, title: locked ? 'Only the owner can hand out this role' : null,
              onchange: () => run(async () => {
                try { await app.request(box_.checked ? 'PUT' : 'DELETE', `${gpath(g)}/members/${encodeURIComponent(m.user.id)}/roles/${encodeURIComponent(r.id)}`); }
                catch (e) { box_.checked = !box_.checked; throw e; }
              }),
            });
            box_.checked = held.has(r.id);
            return h('li', null, h('label', { class: 'mod-check' }, box_, swatch(r.color), h('span', null, r.name)));
          })));
        };
        draw();
        const off = app.on('dispatch', (t, d) => { if (t === 'GUILD_ROLES_UPDATE' && d.guild_id === g.id && box.isConnected) draw(); });
        const watch = new MutationObserver(() => { if (!box.isConnected) { off(); watch.disconnect(); } });
        watch.observe(document.body, { childList: true });
      },
    });
  }

  const swatch = (color) => h('span', { class: 'mod-swatch' + (color ? '' : ' is-none'), style: color ? `background:${color}` : null, 'aria-hidden': 'true' });

  // ---- the Roles section of the space sheet: a list, and an editor saved through the sheet's save bar ----
  const holders = (gid, rid) => Object.values(entryOf(gid)?.member_roles || {}).filter((ids) => Array.isArray(ids) && ids.includes(rid)).length;
  const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

  function renderRoles(body, ctx) {
    const g = ctx.guild;
    const iAmOwner = g.owner_id === me()?.id;
    const rpath = (r) => `${gpath(g)}/roles/${encodeURIComponent(r.id)}`;
    let editing = null; // null = the list, 'new' or a role id
    let dirty = false;

    const go = async (next) => {
      if (dirty && !await app.confirm({ title: 'Discard unsaved changes?', text: 'What you changed in this role has not been saved.', confirmLabel: 'Discard', danger: true })) return;
      if (!ctx.alive()) return;
      dirty = false; ctx.dirty(false);
      editing = next;
      draw();
    };

    const list = () => {
      ctx.title('Roles');
      const roles = [...rolesOf(g.id)].reverse();
      const make = h('button', { class: 'st-make mod-new', type: 'button', onclick: () => go('new') }, app.icon('plus'), 'New role');
      body.replaceChildren(make, roles.length === 0
        ? app.ghostList({
          cls: 'st-ghost', rows: [['stewards', 'shield'], ['readers', 'shield'], ['newcomers', 'shield']],
          note: 'No roles yet. A role gives the people who hold it permissions and a name colour; the highest coloured role names them.',
        })
        : h('ul', { class: 'st-list mod-roles', 'aria-label': 'Roles, highest first' }, roles.map((r) => h('li', null,
          h('button', { class: 'mod-role', type: 'button', 'data-role-id': r.id, onclick: () => go(r.id) },
            swatch(r.color),
            h('span', { class: 'st-row-main' }, h('span', { class: 'st-row-title mod-role-name' }, r.name),
              h('span', { class: 'st-row-meta mod-role-n' }, `${plural(holders(g.id, r.id), 'person', 'people')} · ${plural(r.permissions.length, 'permission')}`)),
            h('span', { class: 'mod-go', 'aria-hidden': 'true' }, app.icon('down')))))));
    };

    const edit = () => {
      const role = editing === 'new' ? null : rolesOf(g.id).find((r) => r.id === editing);
      if (editing !== 'new' && !role) { editing = null; list(); return; }
      ctx.title(role ? role.name : 'New role');
      const locked = !iAmOwner && !!role?.permissions.includes('manage_roles');
      const first = { name: role?.name || '', color: role?.color || null, perms: new Set(role?.permissions || []) };

      const name = h('input', { id: 'mod-name', class: 'st-input', type: 'text', maxlength: 32, autocomplete: 'off', disabled: locked, placeholder: 'stewards' });
      name.value = first.name;
      const nameField = h('div', { class: 'st-field' }, h('label', { class: 'st-label', for: 'mod-name' }, 'name'), name);

      const hasColor = h('input', { id: 'mod-has-color', class: 'switch', type: 'checkbox', disabled: locked });
      hasColor.checked = !!first.color;
      const color = h('input', { id: 'mod-color', type: 'color', 'aria-label': 'Role colour', disabled: locked });
      color.value = first.color || '#dcd56a';
      const sample = h('span', { class: 'mod-sample' }, me() ? app.displayName?.(me(), { guild: g }) || me().username : 'a member');
      const colorField = h('div', { class: 'st-field mod-color-field' },
        h('span', { class: 'st-label' }, 'name colour'),
        h('div', { class: 'mod-color-row' }, h('label', { class: 'mod-color-toggle', for: 'mod-has-color' }, hasColor, h('span', null, 'colour names')), color,
          h('span', { class: 'mod-sample-line', 'aria-hidden': 'true' }, 'reads as ', sample)));

      const checks = PERMS.map(([key, title, hint]) => {
        const box = h('input', { type: 'checkbox', class: 'switch', 'aria-label': permName(key), 'data-perm': key, disabled: locked || (key === 'manage_roles' && !iAmOwner) });
        box.checked = first.perms.has(key);
        const row = h('li', { class: 'mod-perm' }, h('label', { class: 'mod-check' }, h('span', { class: 'mod-check-text' }, h('span', null, title), h('small', null, hint)), box));
        return { key, box, row };
      });
      const groups = PERM_GROUPS.map(([label, keys]) => h('div', { class: 'mod-perm-group' },
        h('h3', { class: 'st-sub' }, label),
        h('ul', { class: 'mod-checks', 'aria-label': label }, checks.filter((c) => keys.includes(c.key)).map((c) => c.row))));

      const err = h('p', { class: 'st-err', role: 'alert', hidden: true });
      const now = () => ({ name: name.value.trim(), color: hasColor.checked ? color.value : null, permissions: checks.filter((c) => c.box.checked).map((c) => c.key) });
      const sync = () => {
        const v = now();
        color.hidden = !hasColor.checked;
        sample.style.color = v.color || '';
        nameField.classList.toggle('is-changed', v.name !== first.name);
        colorField.classList.toggle('is-changed', (v.color || null) !== (first.color || null));
        for (const c of checks) c.row.classList.toggle('is-changed', c.box.checked !== first.perms.has(c.key));
        dirty = !locked && (editing === 'new' || v.name !== first.name || (v.color || null) !== (first.color || null) || checks.some((c) => c.box.checked !== first.perms.has(c.key)));
        ctx.dirty(dirty, { save, reset });
      };
      const reset = () => {
        name.value = first.name; hasColor.checked = !!first.color; color.value = first.color || '#dcd56a';
        for (const c of checks) c.box.checked = first.perms.has(c.key);
        err.hidden = true; sync();
      };
      const save = async () => {
        const payload = now();
        if (!payload.name) { err.textContent = 'Give the role a name.'; err.hidden = false; name.focus(); throw new Error('Give the role a name.'); }
        await app.request(role ? 'PATCH' : 'POST', role ? rpath(role) : `${gpath(g)}/roles`, payload);
        if (!ctx.alive()) return;
        dirty = false; ctx.dirty(false);
        app.toast(role ? 'Role saved.' : `Made the role ${payload.name}.`);
        editing = null; draw();
      };
      for (const el of [name, hasColor, color, ...checks.map((c) => c.box)]) el.addEventListener(el === name || el === color ? 'input' : 'change', sync);

      const del = role && h('div', { class: 'mod-del' }, h('button', {
        class: 'st-word danger', type: 'button', disabled: locked,
        onclick: () => run(async () => {
          if (!await app.confirm({ title: `Delete ${role.name}?`, text: `${plural(holders(g.id, role.id), 'person', 'people')} lose its permissions and colour.`, confirmLabel: 'Delete role', danger: true })) return;
          await app.request('DELETE', rpath(role));
          if (!ctx.alive()) return;
          dirty = false; ctx.dirty(false); editing = null; draw();
        }),
      }, 'delete this role'));

      body.replaceChildren(
        h('button', { class: 'st-word mod-back', type: 'button', onclick: () => go(null) }, '← all roles'),
        locked ? h('p', { class: 'st-help' }, 'Only the owner can change a role that holds manage roles.') : '',
        h('div', { class: 'mod-form' }, nameField, colorField, groups, err, del));
      sync();
      if (!locked) name.focus();
    };

    const draw = () => (editing === null ? list() : edit());
    // A live update repaints the list, but never a form someone is changing.
    ctx.cleanup(app.on('dispatch', (t, d) => {
      if (t !== 'GUILD_ROLES_UPDATE' || d?.guild_id !== g.id) return;
      if (editing === null) list();
      else if (editing !== 'new' && !rolesOf(g.id).some((r) => r.id === editing)) { dirty = false; ctx.dirty(false); editing = null; list(); }
    }));
    draw();
  }

  app.addSettingsSection({
    id: 'roles', scope: 'space', label: 'Roles', group: 'people', order: 20,
    lede: 'Roles give the people who hold them permissions and a name colour. The list runs from the highest role down.',
    when: (ctx) => can('manage_roles', ctx.guild), render: renderRoles,
  });

  // ---- danger zones: the last section of each sheet, confirmed by typing the name ----
  const typedConfirm = (body, { lead, what, name, label, run: act }) => {
    const input = h('input', { id: 'mod-typed', class: 'st-input', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: name });
    const go = h('button', { class: 'btn btn-danger', type: 'button', disabled: true }, label);
    const err = h('p', { class: 'st-err', role: 'alert', hidden: true });
    input.addEventListener('input', () => { go.disabled = input.value !== name; });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !go.disabled) go.click(); });
    go.addEventListener('click', async () => {
      go.disabled = true; err.hidden = true;
      try { await act(); } catch (e) { err.textContent = (e && e.message) || 'Something went wrong.'; err.hidden = false; go.disabled = input.value !== name; }
    });
    body.replaceChildren(h('div', { class: 'st-danger' }, lead,
      h('div', { class: 'st-field' }, h('label', { class: 'st-label', for: 'mod-typed' }, `type ${what} to confirm`), input), err,
      h('div', { class: 'st-danger-go' }, go)));
  };

  app.addSettingsSection({
    id: 'delete-space', scope: 'space', label: 'Delete space', danger: true,
    lede: 'The one thing here that cannot be taken back.',
    when: (ctx) => !!ctx.guild && ctx.guild.owner_id === me()?.id,
    render: (body, ctx) => {
      const g = ctx.guild;
      typedConfirm(body, {
        what: 'the space’s name', name: g.name, label: 'Delete space',
        lead: [h('p', null, 'Deleting ', h('strong', null, g.name), ' removes every channel, message, role and invite in it, for everyone. It cannot be undone.'),
          h('p', null, 'If you only want to step back, give someone a role that manages the space instead.')],
        run: async () => { await app.request('DELETE', gpath(g)); app.removeGuild(g.id); ctx.close(); },
      });
    },
  });
  app.addSettingsSection({
    id: 'leave-space', scope: 'space', label: 'Leave space', danger: true,
    lede: 'Stepping out of this space.',
    when: (ctx) => !!ctx.guild && ctx.guild.owner_id !== me()?.id,
    render: (body, ctx) => {
      const g = ctx.guild;
      const go = h('button', { class: 'btn btn-danger', type: 'button' }, 'Leave space');
      const err = h('p', { class: 'st-err', role: 'alert', hidden: true });
      go.addEventListener('click', async () => {
        go.disabled = true;
        try { await app.request('DELETE', gpath(g) + '/members/@me'); app.removeGuild(g.id); ctx.close(); } catch (e) { err.textContent = (e && e.message) || 'Could not leave.'; err.hidden = false; go.disabled = false; }
      });
      body.replaceChildren(h('div', { class: 'st-danger' },
        h('p', null, 'You leave ', h('strong', null, g.name), '. Your messages stay; you can come back only with a new invite.'), err,
        h('div', { class: 'st-danger-go' }, go)));
    },
  });
  app.addSettingsSection({
    id: 'delete-channel', scope: 'channel', label: 'Delete channel', danger: true,
    lede: 'The one thing here that cannot be taken back.',
    when: (ctx) => !!ctx.guild && !!ctx.channel && can('manage_channels', ctx.guild),
    render: (body, ctx) => {
      const c = ctx.channel;
      typedConfirm(body, {
        what: 'the channel’s name', name: c.name, label: 'Delete channel',
        lead: [h('p', null, 'Deleting ', h('strong', null, '#' + c.name), ' removes its messages and threads for everyone. It cannot be undone.')],
        run: async () => { await app.request('DELETE', cpath(c)); app.removeChannel(c.id); ctx.close(); },
      });
    },
  });
}
