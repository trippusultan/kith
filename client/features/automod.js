// AutoMod client (FEATURES.md 3.16.11): guild menu "AutoMod" with a rules list and editor, and alert cards in the alert channel.

export const TRIGGER_LABELS = { keyword: 'Keywords', mention_spam: 'Mention spam', links: 'Links' };
export const TIMEOUT_CHOICES = [[60, '1 minute'], [300, '5 minutes'], [600, '10 minutes'], [3600, '1 hour'], [86400, '1 day'], [604800, '1 week']];
export const DEFAULT_BLOCK_TEXT = "Your message was blocked by this guild's rules.";

// ---- pure logic (tested in Node) ----

/** Textarea text, one entry per line (commas also split), trimmed, de-duplicated, at most `max` entries. */
export function parseLines(text, max = 50) {
  const out = [];
  for (const part of String(text ?? '').split(/[\n,]/)) {
    const t = part.trim();
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

export const linesText = (list) => (Array.isArray(list) ? list.join('\n') : '');

/** An empty editor draft for a new rule. */
export function newDraft() {
  return {
    name: '', enabled: true, trigger: 'keyword', keywords: '', allow_list: '', mention_limit: '5',
    block: true, block_message: '', alert: false, alert_channel: '', timeout: false, timeout_seconds: 600,
    exempt_roles: [], exempt_channels: [],
  };
}

/** Editor draft for an existing rule. */
export function ruleToDraft(rule) {
  const d = newDraft();
  d.name = rule.name; d.enabled = !!rule.enabled; d.trigger = rule.trigger;
  d.keywords = linesText(rule.keywords); d.allow_list = linesText(rule.allow_list);
  d.mention_limit = rule.mention_limit == null ? '5' : String(rule.mention_limit);
  const act = (type) => (rule.actions || []).find((a) => a.type === type);
  d.block = !!act('block'); d.block_message = act('block')?.message || '';
  d.alert = !!act('alert'); d.alert_channel = act('alert')?.channel_id || '';
  d.timeout = !!act('timeout'); d.timeout_seconds = act('timeout')?.seconds || 600;
  d.exempt_roles = [...(rule.exempt_roles || [])]; d.exempt_channels = [...(rule.exempt_channels || [])];
  return d;
}

/** Request body for a draft, or { error } with a sentence for the person editing. */
export function draftToBody(d) {
  const name = String(d.name ?? '').trim();
  if (!name) return { error: 'Give the rule a name.' };
  if (name.length > 100) return { error: 'The name can be at most 100 characters.' };
  const actions = [];
  if (d.block) {
    const message = String(d.block_message ?? '').trim();
    if (message.length > 150) return { error: 'The block message can be at most 150 characters.' };
    actions.push({ type: 'block', message });
  }
  if (d.alert) {
    if (!d.alert_channel) return { error: 'Choose a channel for the alert.' };
    actions.push({ type: 'alert', channel_id: d.alert_channel });
  }
  if (d.timeout) actions.push({ type: 'timeout', seconds: Number(d.timeout_seconds) });
  if (actions.length === 0) return { error: 'Choose at least one action.' };
  const keywords = parseLines(d.keywords); const allow = parseLines(d.allow_list);
  for (const w of [...keywords, ...allow]) if (w.length > 60) return { error: 'Words can be at most 60 characters.' };
  const body = {
    name, enabled: !!d.enabled, trigger: d.trigger, keywords: d.trigger === 'keyword' ? keywords : [],
    allow_list: d.trigger === 'mention_spam' ? [] : allow, actions, exempt_roles: [...d.exempt_roles], exempt_channels: [...d.exempt_channels],
  };
  if (d.trigger === 'mention_spam') {
    const n = Number(d.mention_limit);
    if (!Number.isInteger(n) || n < 1 || n > 50) return { error: 'The mention limit must be a whole number from 1 to 50.' };
    body.mention_limit = n;
  }
  if (d.trigger === 'keyword' && keywords.length === 0) return { error: 'Add at least one keyword.' };
  return { body };
}

/** One line describing what a rule watches for and does. */
export function ruleSummary(rule) {
  const what = rule.trigger === 'mention_spam' ? `More than ${rule.mention_limit} mentions`
    : rule.trigger === 'links' ? 'Links' : `${(rule.keywords || []).length} ${(rule.keywords || []).length === 1 ? 'keyword' : 'keywords'}`;
  const verbs = (rule.actions || []).map((a) => (a.type === 'block' ? 'block' : a.type === 'alert' ? 'alert' : 'time out'));
  return `${what}. ${verbs.length ? verbs[0][0].toUpperCase() + verbs.join(', ').slice(1) : 'No actions'}.`;
}

/** Heading of an alert card: "AutoMod blocked a message from X in #c". */
export function alertTitle(alert, channelName) {
  const who = alert?.user?.username || 'someone';
  return `AutoMod ${alert?.blocked ? 'blocked' : 'flagged'} a message from ${who} in ${channelName ? '#' + channelName : 'a channel'}`;
}

/** Applies an AUTOMOD_RULES_UPDATE payload to the stored list for its guild; returns the new list or null when the payload is unusable. */
export function rulesFromUpdate(d) {
  return d && typeof d.guild_id === 'string' && Array.isArray(d.rules) ? d.rules : null;
}

// ---- install ----

export function install(app) {
  const { h } = app;
  app.loadStyle('features/automod.css');
  const me = () => app.state.me;
  const canManage = (g) => !!g && !!app.can('manage_guild', g, me()?.id);
  const gpath = (g) => `/api/guilds/${encodeURIComponent(g.id)}/automod/rules`;
  const fail = (e) => app.toast(e && e.message ? e.message : 'Something went wrong.');
  const run = async (fn) => { try { await fn(); } catch (e) { fail(e); } };

  let panel = null; // { gid, handle, rules, editing, draw }
  const closePanel = () => { const p = panel; panel = null; p?.handle.close(); };

  app.on('dispatch', (t, d) => {
    if (t === 'AUTOMOD_RULES_UPDATE') {
      const rules = rulesFromUpdate(d);
      if (rules && panel && panel.gid === d.guild_id) { panel.rules = rules; if (!panel.editing) panel.draw(); }
    } else if (t === 'GUILD_DELETE' && d && panel?.gid === d.id) closePanel();
  });
  app.on('logout', closePanel);
  app.on('channel-selected', () => { if (panel && panel.gid !== app.state.guildId) closePanel(); });

  app.addGuildMenuItem({ id: 'automod', label: 'AutoMod', when: canManage, run: (g) => openRules(g) });

  // ---- alert cards ----
  app.addMessageDecorator?.((m, slots) => {
    const a = m.automod_alert;
    if (!a || typeof a !== 'object') return;
    const channel = app.state.channels.get(a.channel_id);
    slots.text.replaceChildren(h('div', { class: 'automod-card' + (a.blocked ? ' blocked' : ''), role: 'group', 'aria-label': 'AutoMod alert' },
      h('div', { class: 'automod-card-head' }, h('strong', null, alertTitle(a, channel?.name)), h('span', { class: 'automod-card-rule' }, `Rule: ${a.rule_name}`)),
      h('blockquote', { class: 'automod-card-body' }, a.content || '')));
  });

  // ---- panel ----
  function openRules(g) {
    closePanel();
    const handle = app.openPanel({ title: 'AutoMod', onClose: () => { if (panel?.handle === handle) panel = null; }, render: () => {} });
    const p = { gid: g.id, handle, rules: [], editing: false, draw: null };
    panel = p;
    const body = handle.body;
    const live = () => panel === p;

    p.draw = () => {
      if (!live()) return;
      p.editing = false;
      const add = h('button', { class: 'btn btn-primary', type: 'button', onclick: () => edit(null, add) }, 'New rule');
      add.disabled = p.rules.length >= 10;
      body.replaceChildren(
        h('p', { class: 'automod-intro' }, 'Rules check every message in this space. Owners and members who can manage the space are never affected.'),
        add,
        p.rules.length === 0 ? h('p', { class: 'automod-empty' }, 'No rules yet.') : h('ul', { class: 'automod-list' }, p.rules.map((r) => row(r))));
    };

    function row(r) {
      const sw = h('input', { type: 'checkbox', id: `am-on-${r.id}`, class: 'automod-switch', 'aria-label': `${r.name} enabled` });
      sw.checked = !!r.enabled;
      sw.addEventListener('change', () => run(async () => {
        try { await app.request('PATCH', `${gpath(g)}/${encodeURIComponent(r.id)}`, { enabled: sw.checked }); } catch (e) { sw.checked = !sw.checked; throw e; }
      }));
      const editBtn = h('button', { class: 'btn', type: 'button', 'aria-label': `Edit ${r.name}`, onclick: () => edit(r, editBtn) }, 'Edit');
      const delBtn = h('button', {
        class: 'btn', type: 'button', 'aria-label': `Delete ${r.name}`,
        onclick: () => run(async () => {
          if (!(await app.confirm({ title: 'Delete rule', text: `Delete “${r.name}”?`, confirmLabel: 'Delete', danger: true }))) return;
          await app.request('DELETE', `${gpath(g)}/${encodeURIComponent(r.id)}`);
        }),
      }, 'Delete');
      return h('li', { class: 'automod-row' }, sw,
        h('div', { class: 'automod-who' }, h('strong', null, r.name), h('span', { class: 'automod-meta' }, `${TRIGGER_LABELS[r.trigger] || r.trigger}. ${ruleSummary(r)}`)),
        editBtn, delBtn);
    }

    async function edit(rule, opener) {
      p.editing = true;
      const d = rule ? ruleToDraft(rule) : newDraft();
      let roles = [];
      try { const r = await app.request('GET', `/api/guilds/${encodeURIComponent(g.id)}/roles`); if (Array.isArray(r)) roles = r; } catch { /* moderation absent: no role exemptions */ }
      if (!live()) return;
      const textChannels = [...app.state.channels.values()].filter((c) => c.guild_id === g.id && c.type === 'text');
      const id = (s) => `am-${s}`;
      const field = (label, input, hint) => h('label', { class: 'field', for: input.id }, h('span', null, label), input, hint && h('small', { class: 'automod-hint' }, hint));
      const name = h('input', { id: id('name'), type: 'text', maxlength: 100, value: d.name });
      const trigger = h('select', { id: id('trigger') }, Object.entries(TRIGGER_LABELS).map(([v, l]) => h('option', { value: v }, l)));
      trigger.value = d.trigger;
      const keywords = h('textarea', { id: id('keywords'), rows: 4, spellcheck: 'false' }); keywords.value = d.keywords;
      const allow = h('textarea', { id: id('allow'), rows: 3, spellcheck: 'false' }); allow.value = d.allow_list;
      const limit = h('input', { id: id('limit'), type: 'number', min: 1, max: 50, value: d.mention_limit });
      const kwField = field('Keywords', keywords, 'One per line. Put * at the start or end to match inside words; otherwise whole words only.');
      const allowField = field('Allowed words', allow, 'One per line. Ignored when checking keywords; for links, allowed hosts such as example.com.');
      const limitField = field('Mention limit', limit, 'Block messages with more than this many different mentions.');
      const sync = () => { kwField.hidden = trigger.value !== 'keyword'; allowField.hidden = trigger.value === 'mention_spam'; limitField.hidden = trigger.value !== 'mention_spam'; };
      trigger.addEventListener('change', sync); sync();

      const check = (label, checked) => { const c = h('input', { type: 'checkbox' }); c.checked = checked; return { c, node: h('label', { class: 'automod-check' }, c, h('span', null, label)) }; };
      const enabled = check('Rule is on', d.enabled);
      const blockC = check('Block the message', d.block);
      const blockMsg = h('input', { id: id('blockmsg'), type: 'text', maxlength: 150, placeholder: DEFAULT_BLOCK_TEXT, value: d.block_message, 'aria-label': 'Message shown to the sender' });
      const alertC = check('Send an alert to a channel', d.alert);
      const alertCh = h('select', { id: id('alertch'), 'aria-label': 'Alert channel' }, textChannels.map((c) => h('option', { value: c.id }, '#' + c.name)));
      alertCh.value = d.alert_channel || textChannels[0]?.id || '';
      const toC = check('Time out the sender', d.timeout);
      const toSel = h('select', { id: id('timeout'), 'aria-label': 'Timeout length' }, TIMEOUT_CHOICES.map(([v, l]) => h('option', { value: String(v) }, l)));
      toSel.value = String(d.timeout_seconds);
      const group = (title, items, selected, label) => {
        const boxes = items.map((it) => { const c = check(label(it), selected.includes(it.id)); c.item = it; return c; });
        return { boxes, node: h('fieldset', { class: 'automod-group' }, h('legend', null, title), boxes.length ? boxes.map((b) => b.node) : h('p', { class: 'automod-empty' }, 'None available.')) };
      };
      const roleG = group('Exempt roles', roles, d.exempt_roles, (r) => r.name);
      const chanG = group('Exempt channels', textChannels, d.exempt_channels, (c) => '#' + c.name);
      const err = h('p', { class: 'form-error', role: 'alert' });
      const finish = () => { p.draw(); if (opener?.isConnected) opener.focus(); else body.querySelector('button')?.focus(); };
      const save = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save');
      const form = h('form', {
        class: 'automod-form',
        onsubmit: async (e) => {
          e.preventDefault();
          const draft = {
            name: name.value, enabled: enabled.c.checked, trigger: trigger.value, keywords: keywords.value, allow_list: allow.value, mention_limit: limit.value,
            block: blockC.c.checked, block_message: blockMsg.value, alert: alertC.c.checked, alert_channel: alertCh.value, timeout: toC.c.checked, timeout_seconds: toSel.value,
            exempt_roles: roleG.boxes.filter((b) => b.c.checked).map((b) => b.item.id), exempt_channels: chanG.boxes.filter((b) => b.c.checked).map((b) => b.item.id),
          };
          const out = draftToBody(draft);
          if (out.error) { err.textContent = out.error; return; }
          err.textContent = ''; save.disabled = true;
          try {
            await app.request(rule ? 'PATCH' : 'POST', rule ? `${gpath(g)}/${encodeURIComponent(rule.id)}` : gpath(g), out.body);
            finish();
          } catch (ex) { err.textContent = ex && ex.message ? ex.message : 'Could not save the rule.'; save.disabled = false; }
        },
        onkeydown: (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(); } },
      },
      h('h3', { class: 'automod-title' }, rule ? 'Edit rule' : 'New rule'),
      field('Name', name), field('Trigger', trigger), kwField, allowField, limitField,
      h('fieldset', { class: 'automod-group' }, h('legend', null, 'Actions'),
        blockC.node, blockMsg, alertC.node, alertCh, toC.node, toSel),
      roleG.node, chanG.node, enabled.node, err,
      h('div', { class: 'automod-actions' }, h('button', { class: 'btn', type: 'button', onclick: finish }, 'Cancel'), save));
      body.replaceChildren(form);
      name.focus();
    }

    p.draw();
    app.request('GET', gpath(g)).then((rules) => { if (live()) { p.rules = Array.isArray(rules) ? rules : []; if (!p.editing) p.draw(); } },
      (e) => { if (live()) body.replaceChildren(h('p', { class: 'automod-empty' }, e && e.message ? e.message : 'Could not load the rules.')); });
  }
}
