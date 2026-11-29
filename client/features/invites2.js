// Invite management (FEATURES.md 3.15.6): a create dialog with expiry and use limits, and the Invites section of the space
// settings sheet, which lists and revokes them.

export const AGES = [
  { value: '86400', label: '1 day' }, { value: '1800', label: '30 minutes' }, { value: '3600', label: '1 hour' },
  { value: '21600', label: '6 hours' }, { value: '43200', label: '12 hours' }, { value: '604800', label: '7 days' },
  { value: '0', label: 'Never' },
];
export const USES = [
  { value: '0', label: 'No limit' }, { value: '1', label: '1 use' }, { value: '5', label: '5 uses' }, { value: '10', label: '10 uses' },
  { value: '25', label: '25 uses' }, { value: '50', label: '50 uses' }, { value: '100', label: '100 uses' },
];

/** The invite link for a code; opening it asks to join (see install). */
export const inviteLink = (origin, code) => `${origin}/#invite=${encodeURIComponent(code)}`;

/** The code from a location hash like "#invite=abc", else null. */
export const codeFromHash = (hash) => {
  const m = /^#invite=([A-Za-z0-9]{1,32})$/.exec(String(hash || ''));
  return m ? m[1] : null;
};

/** Whether an invite can no longer be used (expired or all uses taken). */
export const isDead = (inv, now = Date.now()) =>
  (!!inv.expires_at && Date.parse(inv.expires_at) <= now) || (inv.max_uses > 0 && inv.uses >= inv.max_uses);

/** "Expires in 3 hours", "Expired", "Never expires". */
export function expiryText(inv, now = Date.now()) {
  if (!inv.expires_at) return 'Never expires';
  const left = Math.round((Date.parse(inv.expires_at) - now) / 1000);
  if (!(left > 0)) return 'Expired';
  const [n, unit] = left >= 86400 ? [Math.ceil(left / 86400), 'day'] : left >= 3600 ? [Math.ceil(left / 3600), 'hour'] : [Math.max(1, Math.ceil(left / 60)), 'minute'];
  return `Expires in ${n} ${unit}${n === 1 ? '' : 's'}`;
}

/** "3 of 5 uses" or "3 uses". */
export const usesText = (inv) => (inv.max_uses > 0 ? `${inv.uses} of ${inv.max_uses} uses` : `${inv.uses} ${inv.uses === 1 ? 'use' : 'uses'}`);

export function install(app) {
  app.loadStyle('features/invites2.css');
  const { h } = app;
  const base = (gid) => `/api/guilds/${encodeURIComponent(gid)}/invites`;
  const fail = (e) => { if (!e || !e.toasted) app.toast((e && e.message) || 'Something went wrong with that invite.'); };
  let epoch = 0; // bumped on logout so a late response never opens a dialog for the old account

  async function showLink(code) {
    const link = inviteLink(location.origin, code);
    let copied = false;
    try { await navigator.clipboard.writeText(link); copied = true; } catch { /* the field below can still be copied by hand */ }
    await app.dialog({
      title: 'Invite link', cancelLabel: 'Close', submitLabel: false,
      text: copied ? 'The link is copied. Anyone who opens it can join; they can also paste the code on its own.' : 'Send this link to the person you want to invite. They can also paste the code on its own.',
      fields: [{ name: 'link', label: 'Link', value: link, readonly: true }, { name: 'code', label: 'Code', value: code, readonly: true }],
    });
  }

  async function createFlow(guild) {
    const mine = epoch;
    let made = null;
    const values = await app.dialog({
      title: 'Invite people', submitLabel: 'Create link',
      text: 'Choose when the link stops working and how many people can join with it.',
      fields: [
        { name: 'max_age', label: 'Expires after', type: 'select', options: AGES, value: '86400' },
        { name: 'max_uses', label: 'Maximum uses', type: 'select', options: USES, value: '0' },
      ],
      onSubmit: async (v) => { made = await app.request('POST', `${base(guild.id)}/advanced`, { max_age: Number(v.max_age), max_uses: Number(v.max_uses) }); },
    });
    if (values && made && mine === epoch) await showLink(made.code);
  }

  // The Invites section of the space sheet: every live and spent link, how far each has gone, and a word to revoke it.
  function renderInvites(body, ctx) {
    const guild = ctx.guild;
    const mine = epoch;
    const box = h('div', { class: 'inv-box' }, app.ruled('rows', 'Loading invite links'));
    const make = h('button', { class: 'st-make inv-new', type: 'button', onclick: () => createFlow(guild).then(reload, fail) }, app.icon('plus'), 'New invite link');
    const draw = (rows) => {
      if (!ctx.alive()) return;
      const live = rows.filter((inv) => !isDead(inv));
      const dead = rows.filter((inv) => isDead(inv));
      box.replaceChildren(...(rows.length === 0
        ? [app.ghostList({
          cls: 'st-ghost', rows: [['a link for the book club', 'link'], ['a link for one friend', 'link']],
          note: 'No invite links yet. Anyone with a link can join until it expires or runs out of uses; you choose both when you make it.',
        })]
        : [
          live.length ? h('ul', { class: 'st-list inv-list', 'aria-label': 'Working invites' }, live.map(row)) : null,
          dead.length ? h('h3', { class: 'st-sub' }, 'expired or used up') : null,
          dead.length ? h('ul', { class: 'st-list inv-list', 'aria-label': 'Expired or used up' }, dead.map(row)) : null,
        ]).filter(Boolean));
    };
    async function reload() {
      try { draw(await app.request('GET', base(guild.id))); } catch (e) {
        if (ctx.alive()) box.replaceChildren(h('p', { class: 'st-err', role: 'alert' }, (e && e.message) || 'Could not load invites.'));
      }
    }
    const row = (inv) => {
      const fill = inv.max_uses > 0 ? Math.min(1, inv.uses / inv.max_uses) : 0;
      const copy = h('button', { class: 'st-word', type: 'button', 'aria-label': `Copy the link for invite ${inv.code}` }, 'copy link');
      copy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(inviteLink(location.origin, inv.code)); app.toast('Link copied.'); } catch { showLink(inv.code); }
      });
      const revoke = h('button', { class: 'st-word danger', type: 'button', 'aria-label': `Revoke invite ${inv.code}` }, 'revoke');
      revoke.addEventListener('click', async () => {
        if (!await app.confirm({ title: 'Revoke this invite?', text: `The code ${inv.code} will stop working.`, confirmLabel: 'Revoke', danger: true })) return;
        if (!ctx.alive() || mine !== epoch) return;
        try { await app.request('DELETE', `/api/invites/${encodeURIComponent(inv.code)}`); } catch (e) { fail(e); }
        await reload();
        if (ctx.alive()) box.querySelector('button')?.focus();
      });
      const dead = isDead(inv);
      return h('li', { class: 'st-row inv-row' + (dead ? ' inv-dead' : ''), 'data-code': inv.code },
        h('div', { class: 'st-row-main' },
          h('code', { class: 'inv-code' }, inv.code),
          inv.max_uses > 0 && h('span', { class: 'inv-meter', 'aria-hidden': 'true', style: `--fill:${fill}` }),
          h('span', { class: 'st-row-meta inv-meta' }, `${inv.creator ? 'by ' + inv.creator.username + ' · ' : ''}${usesText(inv)} · ${expiryText(inv).toLowerCase()}`)),
        h('div', { class: 'st-row-acts' }, dead ? null : copy, revoke));
    };
    body.replaceChildren(make, box);
    reload();
  }

  app.addSettingsSection({
    id: 'invites', scope: 'space', label: 'Invites', group: 'people', order: 30,
    lede: 'Links that let people in. Each one stops working when it expires or runs out of uses.',
    when: (ctx) => can('manage_guild', ctx.guild), render: renderInvites,
  });

  const can = (perm, g) => { try { return !!app.can(perm, g); } catch { return false; } };
  app.addGuildMenuItem({ id: 'invite-create', label: 'Invite people…', run: createFlow });
  app.addGuildMenuItem({ id: 'invite-list', label: 'Invites', when: (g) => can('manage_guild', g), run: (g) => app.openSettings('space', { guild: g }, 'invites', document.querySelector('.guild-name')) });

  // The side-header "Copy invite" button hands out a plain code; route it through the dialog instead.
  document.addEventListener('click', (e) => {
    const btn = e.target instanceof Element ? e.target.closest('button[aria-label="Copy invite"]') : null;
    if (!btn) return;
    const g = app.state.guilds.get(app.state.guildId);
    if (!g) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    createFlow(g).catch(fail);
  }, true);

  // Opening a link made above asks before joining.
  app.on('ready', async () => {
    const code = codeFromHash(location.hash);
    if (!code) return;
    try { history.replaceState(null, '', location.pathname + location.search); } catch { /* keep the hash */ }
    if (!await app.confirm({
      kicker: 'invite · ' + code, tile: 'link', title: 'Join this space?', confirmLabel: 'Join',
      text: 'You opened an invite link. The space joins your rail, and you can leave it any time.',
    })) return;
    try { await app.request('POST', `/api/invites/${encodeURIComponent(code)}`); } catch (e) {
      app.toast(e && e.status === 404 ? 'That invite has expired or does not exist.' : (e && e.message) || 'Could not join.');
    }
  });

  app.on('logout', () => { epoch++; document.querySelectorAll('dialog.dlg').forEach((d) => { if (d.querySelector('.inv-box')) d.close(); }); });
}
