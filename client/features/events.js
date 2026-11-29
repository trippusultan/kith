// Scheduled events client (FEATURES.md 3.16.4): guild menu "Events" panel, "Create event…" dialog, a count chip above the channels
// and a toast when an event you are interested in starts. Pure helpers are exported for tests; install() wires them to the DOM.

export const LIMITS = { name: 100, description: 1000, location: 100 };
const OPEN = ['scheduled', 'active'];

/* ---------- pure helpers ---------- */

const pad = (n) => String(n).padStart(2, '0');

/** ISO string -> value for <input type="datetime-local"> in local time ('' when unusable). */
export function toLocalInput(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** datetime-local value (local time) -> ISO string, or null. */
export function fromLocalInput(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * The request body for the typed form, or { error, field } when it cannot be sent.
 * draft = { name, description, where: { kind: 'voice'|'stage'|'external', id? }, location, start, end } (start/end are datetime-local values).
 * `existing` (an event being edited) keeps an unchanged start out of the body, so a running event can still be renamed.
 */
export function buildEvent(draft, existing = null, now = Date.now()) {
  const name = String(draft.name ?? '').trim();
  if (!name || name.length > LIMITS.name) return { error: `Give the event a name of 1 to ${LIMITS.name} characters.`, field: 'name' };
  const description = String(draft.description ?? '').trim();
  if (description.length > LIMITS.description) return { error: `The description can be at most ${LIMITS.description} characters.`, field: 'description' };
  const start = fromLocalInput(draft.start);
  if (!start) return { error: 'Pick a start date and time.', field: 'start' };
  const startChanged = !existing || start !== existing.start_at;
  if (startChanged && Date.parse(start) <= now) return { error: 'The start must be in the future.', field: 'start' };
  let end = null;
  if (draft.end) {
    end = fromLocalInput(draft.end);
    if (!end) return { error: 'The end is not a valid date and time.', field: 'end' };
    if (Date.parse(end) <= Date.parse(start)) return { error: 'The end must be after the start.', field: 'end' };
  }
  const where = draft.where || { kind: 'external' };
  const body = { name, description, end_at: end, location_type: where.kind };
  if (startChanged) body.start_at = start;
  if (where.kind === 'external') {
    const location = String(draft.location ?? '').trim();
    if (!location || location.length > LIMITS.location) return { error: `Say where it happens, up to ${LIMITS.location} characters.`, field: 'location' };
    if (!end) return { error: 'An event somewhere else needs an end time.', field: 'end' };
    body.location = location;
    body.channel_id = null;
  } else {
    if (!where.id) return { error: 'Pick a channel.', field: 'where' };
    body.channel_id = where.id;
    body.location = null;
  }
  return { body };
}

/** Open events (scheduled or active) of a Map<id, event>, soonest first. */
export function openEvents(map) {
  return [...(map?.values() ?? [])].filter((e) => OPEN.includes(e.status))
    .sort((a, b) => (a.start_at < b.start_at ? -1 : a.start_at > b.start_at ? 1 : String(a.id).localeCompare(String(b.id), undefined, { numeric: true })));
}

/** Applies a gateway event to Map<guildId, Map<id, event>>. Returns { before, after } for the touched event (either may be null). */
export function applyDispatch(byGuild, t, d) {
  if (!d || typeof d !== 'object') return null;
  if (t === 'GUILD_EVENT_CREATE' || t === 'GUILD_EVENT_UPDATE') {
    if (d.id == null || d.guild_id == null) return null;
    const map = byGuild.get(d.guild_id) ?? new Map();
    const before = map.get(d.id) ?? null;
    if (OPEN.includes(d.status)) map.set(d.id, d); else map.delete(d.id);
    byGuild.set(d.guild_id, map);
    return { before, after: d };
  }
  if (t === 'GUILD_EVENT_DELETE') {
    const map = byGuild.get(d.guild_id);
    const before = map?.get(d.id) ?? null;
    map?.delete(d.id);
    return { before, after: null };
  }
  if (t === 'CHANNEL_DELETE') { // the server deletes events tied to a deleted channel without telling us
    for (const map of byGuild.values()) for (const [id, e] of map) if (e.channel_id === d.id) map.delete(id);
  }
  return null;
}

/** True when an update moves an event the user follows from scheduled to active. */
export const justStarted = (change, interested) => !!change && !!change.before && change.before.status === 'scheduled'
  && !!change.after && change.after.status === 'active' && interested.has(change.after.id);

const FORMAT = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
/** "Sat, Nov 8, 7:00 PM" style label; an active event says so. */
export function whenLabel(ev, locale) {
  if (ev.status === 'active') return 'Happening now';
  const d = new Date(ev.start_at);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(locale, FORMAT);
}

export const interestedLabel = (n) => `${n} interested`;
export const chipLabel = (n) => `${n} upcoming ${n === 1 ? 'event' : 'events'}`;

/** Which management buttons an event offers. `manager` = may edit (creator or manage_events). */
export function actionsFor(ev, manager) {
  if (!manager) return [];
  const out = [];
  if (ev.status === 'scheduled') out.push('start');
  if (ev.status === 'active') out.push('end');
  if (ev.status === 'scheduled') out.push('cancel');
  out.push('edit', 'delete');
  return out;
}

/* ---------- browser side ---------- */

export function install(app) {
  const { h } = app;
  app.loadStyle('features/events.css');
  app.addIcon('calendar', 'M5 6h14v14H5zM5 10h14M9 3v4M15 3v4');

  const byGuild = new Map(); // guildId -> Map<eventId, event> (scheduled and active only)
  const interested = new Set(); // event ids the signed-in user marked
  let panel = null; // { handle, gid } while the events panel is open

  const me = () => app.state.me;
  const guildOf = (id) => app.state.guilds.get(id) || null;
  const canManageEvents = (g) => !!g && !!me() && app.can('manage_events', g, me().id);
  const isManager = (ev) => !!me() && (ev.creator?.id === me().id || canManageEvents(guildOf(ev.guild_id)));
  const upcoming = (gid) => openEvents(byGuild.get(gid));

  /* ---------- count chip above the channel list ---------- */

  const chip = h('button', { class: 'ev-chip', type: 'button', hidden: true, 'aria-label': 'Open events', onclick: () => showPanel() },
    app.icon('calendar'), h('span', { class: 'ev-chip-text' }));
  const syncChip = () => {
    const section = document.querySelector('.chan-section');
    const list = section && section.querySelector('.channels');
    if (section && chip.parentElement !== section) section.insertBefore(chip, list || null);
    const gid = app.state.guildId;
    const n = guildOf(gid) ? upcoming(gid).length : 0;
    chip.hidden = n === 0;
    const label = chipLabel(n);
    chip.querySelector('.ev-chip-text').textContent = label;
    chip.setAttribute('aria-label', label + '. Open events.');
  };

  /* ---------- requests ---------- */

  const url = (ev, tail = '') => `/api/events/${encodeURIComponent(ev.id)}${tail}`;
  const fail = (e) => { if (!e || !e.toasted) app.toast((e && e.message) || 'Something went wrong with that event.'); };
  const run = async (fn) => { try { await fn(); } catch (e) { fail(e); } };
  // The dispatch that follows each change updates the maps; these calls just ask.
  const setStatus = (ev, status) => run(() => app.request('PATCH', url(ev), { status }));
  const toggleInterest = (ev) => run(() => app.request(interested.has(ev.id) ? 'DELETE' : 'PUT', url(ev, '/rsvp')));
  const remove = (ev, opener) => run(async () => {
    if (!(await app.confirm({ kicker: 'delete the event', tile: 'trash', title: `Delete “${ev.name}”?`, text: 'Interested members are not notified.', confirmLabel: 'Delete event', danger: true }))) return;
    await app.request('DELETE', url(ev));
    opener?.isConnected && opener.focus();
  });

  /* ---------- panel ---------- */

  const placeLabel = (ev) => {
    if (ev.location_type === 'external') return ev.location || '';
    const c = app.state.channels.get(ev.channel_id);
    return (ev.location_type === 'stage' ? 'Stage · ' : 'Voice · ') + (c ? c.name : 'unknown channel');
  };

  function card(ev) {
    const manager = isManager(ev);
    const mine = interested.has(ev.id);
    const act = (key, label, fn, cls = '') => h('button', { class: 'st-word ' + cls, type: 'button', 'data-ev': ev.id, 'data-act': key, onclick: (e) => fn(e.currentTarget) }, label);
    const buttons = [h('button', {
      class: 'st-word ev-interest' + (mine ? ' ev-on' : ''), type: 'button', 'aria-pressed': mine ? 'true' : 'false', 'data-ev': ev.id, 'data-act': 'interest',
      onclick: () => toggleInterest(ev),
    }, mine ? 'interested' : 'mark interested')];
    const labels = { start: 'start', end: 'end', cancel: 'cancel event', edit: 'edit', delete: 'delete' };
    const fns = {
      start: () => setStatus(ev, 'active'), end: () => setStatus(ev, 'completed'), cancel: () => setStatus(ev, 'canceled'),
      edit: (el) => editDialog(ev, el), delete: (el) => remove(ev, el),
    };
    for (const key of actionsFor(ev, manager)) buttons.push(act(key, labels[key], fns[key], key === 'delete' ? 'danger' : ''));
    const place = placeLabel(ev);
    return h('li', { class: 'ev-card' + (ev.status === 'active' ? ' ev-live' : '') },
      h('div', { class: 'ev-when' }, ev.status === 'active' && h('span', { class: 'ev-live-tag' }, 'live'), whenLabel(ev)),
      h('h3', { class: 'ev-name' }, ev.name),
      place && h('div', { class: 'ev-where' }, place),
      ev.description && h('p', { class: 'ev-desc' }, ev.description),
      h('div', { class: 'ev-meta' }, interestedLabel(ev.interested_count ?? 0), ev.creator && ` · by ${app.displayName(ev.creator, { guild: guildOf(ev.guild_id) })}`),
      h('div', { class: 'ev-btns' }, buttons));
  }

  function renderPanel() {
    if (!panel) return;
    const body = panel.body; // set by openPanel's render(container), which runs before openPanel returns
    if (!body) return;
    const focus = document.activeElement;
    const key = body.contains(focus) ? [focus.getAttribute('data-ev'), focus.getAttribute('data-act')] : null;
    const g = guildOf(panel.gid);
    const list = upcoming(panel.gid);
    const head = h('div', { class: 'ev-head' },
      h('span', { class: 'st-kicker' }, 'events · ' + (g?.name || '')),
      canManageEvents(g) && h('button', { class: 'st-make ev-new', type: 'button', onclick: (e) => createDialog(g, e.currentTarget) }, app.icon('plus'), 'New event'));
    body.replaceChildren(head,
      h('div', { class: 'st-sub ev-sub' }, list.length ? `upcoming · ${list.length}` : 'upcoming'),
      list.length
        ? h('ul', { class: 'ev-list' }, list.map(card))
        : h('p', { class: 'slot-empty ev-empty' }, canManageEvents(g) ? 'No upcoming events. Plan one with New event.' : 'No upcoming events.'));
    if (key) {
      const again = [...body.querySelectorAll('[data-act]')].find((b) => b.getAttribute('data-ev') === key[0] && b.getAttribute('data-act') === key[1]);
      again?.focus();
    }
  }

  function showPanel() {
    const g = guildOf(app.state.guildId);
    if (!g) return;
    panel = { gid: g.id, handle: null, body: null };
    const rec = panel;
    rec.handle = app.openPanel({
      title: 'Events',
      render: (container) => { rec.body = container; renderPanel(); },
      onClose: () => { if (panel === rec) panel = null; },
    });
  }

  /* ---------- create and edit dialog ---------- */

  const whereOptions = (g) => {
    const out = [{ value: 'x', label: 'Somewhere else' }];
    const chans = [...app.state.channels.values()].filter((c) => c.guild_id === g.id && (c.type === 'voice' || c.type === 'stage'));
    chans.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    return [...chans.map((c) => ({ value: c.id, label: `${c.type === 'stage' ? 'Stage' : 'Voice'} · ${c.name}`, type: c.type })), ...out];
  };

  async function eventDialog(g, ev, opener) {
    const opts = whereOptions(g);
    const typeOf = new Map(opts.map((o) => [String(o.value), o.type]));
    const startInput = h('input', { id: 'ev-start', type: 'datetime-local', required: true });
    const endInput = h('input', { id: 'ev-end', type: 'datetime-local' });
    startInput.value = ev ? toLocalInput(ev.start_at) : '';
    endInput.value = ev ? toLocalInput(ev.end_at) : '';
    const endLabel = h('span', null, 'Ends');
    const done = await app.dialog({
      kicker: (ev ? 'event · ' : 'new event · ') + g.name, tile: 'calendar',
      title: ev ? 'Edit event' : 'Create event',
      submitLabel: ev ? 'Save' : 'Create',
      fields: [
        { name: 'name', label: 'Name', maxlength: LIMITS.name, value: ev?.name ?? '', placeholder: 'Reading night' },
        { name: 'description', label: 'Description', type: 'textarea', rows: 3, maxlength: LIMITS.description, value: ev?.description ?? '' },
        { name: 'where', label: 'Where', type: 'select', options: opts.map((o) => ({ value: o.value, label: o.label })), value: ev ? (ev.channel_id ?? 'x') : opts[0].value },
        { name: 'location', label: 'Location', maxlength: LIMITS.location, value: ev?.location ?? '', placeholder: 'an address or a link' },
      ],
      content: (box, dlg) => {
        box.append(h('div', { class: 'ev-times' },
          h('label', { class: 'field', for: 'ev-start' }, h('span', null, 'Starts'), startInput),
          h('label', { class: 'field', for: 'ev-end' }, endLabel, endInput)));
        // Location is only asked for somewhere else; a voice or stage room is the place, and its end time is optional.
        const where = dlg.querySelector('[name="where"]');
        const place = dlg.querySelector('[name="location"]')?.closest('.field');
        const sync = () => {
          const external = !typeOf.get(where.value);
          if (place) place.hidden = !external;
          endLabel.textContent = external ? 'Ends' : 'Ends · optional';
        };
        where?.addEventListener('change', sync);
        if (where) sync();
      },
      onSubmit: async (values) => {
        const kind = typeOf.get(values.where) ?? 'external';
        const draft = {
          name: values.name, description: values.description, location: values.location,
          where: kind === 'external' ? { kind } : { kind, id: values.where }, start: startInput.value, end: endInput.value,
        };
        const built = buildEvent(draft, ev);
        if (built.error) throw new Error(built.error);
        await (ev ? app.request('PATCH', url(ev), built.body) : app.request('POST', `/api/guilds/${encodeURIComponent(g.id)}/events`, built.body));
      },
    });
    if (opener?.isConnected) opener.focus();
    return done;
  }
  const createDialog = (g, opener) => eventDialog(g, null, opener);
  const editDialog = (ev, opener) => eventDialog(guildOf(ev.guild_id), ev, opener);

  /* ---------- wiring ---------- */

  const opener = () => document.querySelector('.guild-name') || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  app.addGuildMenuItem({ id: 'events', label: 'Events', when: (g) => !!g, run: () => showPanel() });
  app.addGuildMenuItem({ id: 'create-event', label: 'Create event…', when: (g) => canManageEvents(g), run: (g) => createDialog(g, opener()) });

  const seed = (guild) => {
    if (!guild || guild.id == null) return;
    const map = new Map();
    for (const e of Array.isArray(guild.events) ? guild.events : []) if (e && e.id != null && OPEN.includes(e.status)) map.set(e.id, e);
    byGuild.set(guild.id, map);
  };
  const refresh = () => { syncChip(); renderPanel(); };

  app.on('ready', (d) => {
    byGuild.clear(); interested.clear();
    for (const g of d?.guilds ?? []) seed(g);
    for (const id of d?.event_rsvps ?? []) interested.add(id);
    refresh();
  });
  app.on('guild-selected', () => { if (panel && panel.gid !== app.state.guildId) panel.handle?.close(); syncChip(); });
  app.on('dispatch', (t, d) => {
    if (t === 'GUILD_CREATE') { seed({ id: d?.guild?.id, events: d?.events }); refresh(); return; }
    if (t === 'GUILD_DELETE') { byGuild.delete(d?.id); if (panel?.gid === d?.id) panel.handle?.close(); refresh(); return; }
    if (t === 'EVENT_RSVP_UPDATE') { if (d?.interested) interested.add(d.event_id); else interested.delete(d?.event_id); refresh(); return; }
    const change = applyDispatch(byGuild, t, d);
    if (t === 'GUILD_EVENT_DELETE' && d) interested.delete(d.id);
    if (justStarted(change, interested)) app.toast(`“${change.after.name}” has started.`);
    if (change || t === 'CHANNEL_DELETE') refresh();
  });
  app.on('logout', () => {
    panel?.handle?.close(); panel = null;
    byGuild.clear(); interested.clear();
    chip.hidden = true;
  });
}
