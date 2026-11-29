// Audit log client (FEATURES.md 3.15.5): the Audit log section of the space settings sheet, a day at a time, with an
// action filter and "load older".

export const ACTION_LABELS = {
  member_ban: 'Bans', member_unban: 'Unbans', member_timeout: 'Time outs', member_untimeout: 'Time outs lifted', member_kick: 'Kicks', member_leave: 'Departures',
  channel_create: 'Channels created', channel_update: 'Channels changed', channel_delete: 'Channels deleted',
  role_create: 'Roles created', role_update: 'Roles changed', role_delete: 'Roles deleted', member_role_add: 'Roles given', member_role_remove: 'Roles taken away',
  guild_update: 'Space changes', invite_create: 'Invites created', invite_delete: 'Invites deleted', message_delete: 'Messages removed',
};

// ---- pure logic (tested in Node) ----

const str = (v) => (typeof v === 'string' && v ? v : null);
const quote = (v) => (str(v) ? `“${v}”` : null);

/** One plain-sentence description of an audit entry. `who(id)` resolves a user id to a name (or null). */
export function describe(entry, who = () => null) {
  const d = entry && entry.details && typeof entry.details === 'object' ? entry.details : {};
  const actor = str(entry?.actor?.username) || 'Someone';
  const target = () => str(d.username) || who(entry.target_id) || 'a member';
  switch (entry?.action) {
    case 'member_ban': return `${actor} banned ${target()}${str(d.reason) ? ` for ${quote(d.reason)}` : ''}`;
    case 'member_unban': return `${actor} lifted the ban on ${target()}`;
    case 'member_timeout': return `${actor} timed out ${target()}${Number(d.seconds) > 0 ? ` for ${span(Number(d.seconds))}` : ''}`;
    case 'member_untimeout': return `${actor} lifted the time out on ${target()}`;
    case 'member_kick': return `${actor} kicked ${target()}`;
    case 'member_leave': return `${actor} left the space`;
    case 'channel_create': return `${actor} created the channel ${quote(d.name) || ''}`.trim();
    case 'channel_update': return `${actor} changed the channel ${quote(d.name) || ''}`.trim();
    case 'channel_delete': return `${actor} deleted the channel ${quote(d.name) || ''}`.trim();
    case 'role_create': return `${actor} created the role ${quote(d.name) || ''}`.trim();
    case 'role_update': return `${actor} changed the role ${quote(d.name) || ''}`.trim();
    case 'role_delete': return `${actor} deleted the role ${quote(d.name) || ''}`.trim();
    case 'member_role_add': return `${actor} gave ${quote(d.role_name) || 'a role'} to ${who(entry.target_id) || 'a member'}`;
    case 'member_role_remove': return `${actor} took ${quote(d.role_name) || 'a role'} from ${who(entry.target_id) || 'a member'}`;
    case 'guild_update': return `${actor} changed the space${quote(d.name) ? ` (now ${quote(d.name)})` : ''}`;
    case 'invite_create': return `${actor} created an invite${str(d.code) ? ` ${d.code}` : ''}`;
    case 'invite_delete': return `${actor} deleted an invite${str(d.code) ? ` ${d.code}` : ''}`;
    case 'message_delete': return `${actor} removed a message by ${who(entry.target_id) || 'a member'}`;
    default: return `${actor} did ${String(entry?.action || 'something').replace(/_/g, ' ')}`;
  }
}

function span(sec) {
  if (sec % 86400 === 0) return `${sec / 86400} ${sec === 86400 ? 'day' : 'days'}`;
  if (sec % 3600 === 0) return `${sec / 3600} ${sec === 3600 ? 'hour' : 'hours'}`;
  if (sec % 60 === 0) return `${sec / 60} ${sec === 60 ? 'minute' : 'minutes'}`;
  return `${sec} seconds`;
}

/** Query string for GET audit-log. */
export function queryFor({ before, limit = 50, action } = {}) {
  const q = new URLSearchParams();
  q.set('limit', String(limit));
  if (before) q.set('before', String(before));
  if (action) q.set('action', action);
  return '?' + q.toString();
}

/** Day label for grouping: "today", "yesterday" or "12 nov" (with the year when it is not this one). */
export function dayLabel(iso, now = new Date()) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'undated';
  const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(now) - start(d)) / 86400000);
  if (diff === 0) return 'today';
  if (diff === 1) return 'yesterday';
  const opts = { day: 'numeric', month: 'short' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString([], opts).toLowerCase();
}

// ---- install ----

export function install(app) {
  const { h } = app;
  app.loadStyle('features/audit.css');
  const can = (g) => !!g && !!app.can('view_audit_log', g, app.state.me?.id);

  app.addGuildMenuItem({ id: 'audit-log', label: 'Audit log', when: can, run: (g) => app.openSettings('space', { guild: g }, 'audit', document.querySelector('.guild-name')) });

  // The Audit log section of the space sheet: who changed what, a day at a time, newest first.
  function render(body, ctx) {
    const g = ctx.guild;
    let action = '';
    let entries = [];
    let more = false;
    let busy = false;
    let seq = 0;

    const select = h('select', { id: 'audit-filter', class: 'st-input', onchange: () => { action = select.value; entries = []; load(true); } },
      h('option', { value: '' }, 'everything'),
      Object.entries(ACTION_LABELS).map(([value, label]) => h('option', { value }, label.toLowerCase())));
    const list = h('div', { class: 'audit-days' });
    const status = h('p', { class: 'st-loading audit-status', role: 'status' });
    const moreBtn = h('button', { class: 'st-word audit-more', type: 'button', hidden: true, onclick: () => load(false) }, 'load older');
    body.replaceChildren(
      h('div', { class: 'st-field audit-filter' }, h('label', { class: 'st-label', for: 'audit-filter' }, 'show'), h('span', { class: 'select' }, select)),
      status, list, moreBtn);

    const who = (id) => {
      const m = (app.state.guilds.get(g.id)?.members || []).find((x) => x.user.id === id);
      return m ? app.displayName(m.user, { guild: g }) : null;
    };
    const draw = () => {
      const days = [];
      for (const e of entries) {
        const label = dayLabel(e.created_at);
        if (!days.length || days[days.length - 1].label !== label) days.push({ label, rows: [] });
        days[days.length - 1].rows.push(e);
      }
      list.replaceChildren(...days.map((d) => h('section', { class: 'audit-day' },
        h('h3', { class: 'st-sub' }, d.label),
        h('ul', { class: 'st-list audit-list' }, d.rows.map((e) => h('li', { class: 'audit-row' },
          h('time', { class: 'audit-when', datetime: e.created_at, title: new Date(e.created_at).toLocaleString() },
            new Date(e.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })),
          h('span', { class: 'audit-what' }, describe(e, who))))))));
      if (entries.length === 0 && !busy) {
        status.textContent = '';
        list.replaceChildren(action
          ? h('p', { class: 'st-help audit-none' }, 'Nothing of that kind has happened yet.')
          : app.ghostList({
            cls: 'st-ghost', rows: [['someone was banned', 'ban'], ['a role was made', 'shield'], ['a channel changed', 'hash']],
            note: 'Nothing logged yet. Bans, kicks, time outs, role and channel changes and invites are written here as they happen, newest first.',
          }));
      } else status.textContent = '';
      moreBtn.hidden = !more;
      moreBtn.disabled = busy;
    };
    async function load(fresh) {
      if (busy && !fresh) return;
      busy = true;
      const turn = ++seq;
      status.textContent = '';
      // a fresh log is ruled rows where the days will be; older entries wait at the foot of the list
      if (fresh) list.replaceChildren(app.ruled('rows', 'Loading the log'));
      else { moreBtn.hidden = true; list.append(app.waiting('loading older entries')); }
      const mine = action;
      try {
        const rows = await app.request('GET', `/api/guilds/${encodeURIComponent(g.id)}/audit-log` + queryFor({ action: mine, before: fresh ? null : entries[entries.length - 1]?.id }));
        if (!ctx.alive() || turn !== seq) return;
        entries = fresh ? rows : entries.concat(rows);
        more = rows.length >= 50;
      } catch (e) {
        if (ctx.alive() && turn === seq) { status.textContent = e && e.message ? e.message : 'Could not load the log.'; busy = false; }
        return;
      }
      busy = false;
      draw();
    }
    load(true);
  }

  app.addSettingsSection({
    id: 'audit', scope: 'space', label: 'Audit log', group: 'record', order: 60,
    lede: 'Who changed what in this space, newest first. Only people who may view the log can read it.',
    when: (ctx) => can(ctx.guild), render,
  });
}
