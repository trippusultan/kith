// Hearth on the client (FEATURES.md 3.17): the Hearth page in the user menu (perks, status, redeem a code, and for
// admins: make, list and revoke codes, give Hearth to someone), the member mark beside names, the raised limits, and
// custom emoji from any of your spaces, sent as <:name:id> and drawn from the message's own hearth_emojis.
import { safeUrl, formatSize } from './uploads.js';

const NS = 'http://www.w3.org/2000/svg';
export const TOKEN_RE = /<:([a-z0-9_]{2,32}):(\d{1,20})>/g;
const CODE_SPLIT = /(```[\s\S]*?```|`[^`\n]*`)/;

/**
 * Turns `:name:` into `<:name:id>` when the name is not an emoji of the space the message goes to (`here`, a Set of
 * names) but is one of another of your spaces (`elsewhere`, a Map name -> id). Code spans and blocks are left alone.
 */
export function rewriteEmoji(content, here, elsewhere) {
  return String(content).split(CODE_SPLIT).map((part, i) => (i % 2 === 1 ? part
    : part.replace(/(?<![<a-z0-9_]):([a-z0-9_]{2,32}):(?!\d)/g, (m, name) => (!here.has(name) && elsewhere.has(name) ? `<:${name}:${elsewhere.get(name)}>` : m)))).join('');
}

/** The rows of the perks table: what everyone gets and what a member gets. */
export function perkRows(base, member) {
  const chars = (n) => `${Number(n).toLocaleString('en-US')} characters`;
  return [
    { label: 'Message length', base: chars(base.messageLength), member: chars(member.messageLength) },
    { label: 'File size', base: formatSize(base.uploadBytes), member: formatSize(member.uploadBytes) },
    { label: 'Storage', base: formatSize(base.uploadQuota), member: formatSize(member.uploadQuota) },
    { label: 'Custom emoji', base: 'In their own space', member: 'From any of your spaces, everywhere' },
    { label: 'Badge', base: 'None', member: 'The hearth mark beside your name' },
  ];
}

/** "until 3 March 2027", or null when there is no date. */
export function untilText(until) {
  const t = Date.parse(until);
  return Number.isFinite(t) ? new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : null;
}

/** The hearth mark: a fireplace arch with a flame in it. */
export function hearthMark(size = 14) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('width', String(size)); svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false');
  const arch = document.createElementNS(NS, 'path');
  arch.setAttribute('d', 'M2.5 14.5V7.5a5.5 5.5 0 0 1 11 0v7'); arch.setAttribute('class', 'hearth-arch');
  const hearthLine = document.createElementNS(NS, 'path');
  hearthLine.setAttribute('d', 'M1 14.5h14'); hearthLine.setAttribute('class', 'hearth-arch');
  const flame = document.createElementNS(NS, 'path');
  flame.setAttribute('d', 'M8 13.2c-1.6 0-2.5-1.1-2.5-2.3 0-1.5 1.4-2.3 1.8-3.9 1.3.9 3.2 2.3 3.2 4.1 0 1.2-1 2.1-2.5 2.1z');
  flame.setAttribute('class', 'hearth-flame');
  svg.append(arch, hearthLine, flame);
  return svg;
}

export function install(app) {
  const { h } = app;
  app.loadStyle('features/hearth.css');
  let me = null; // { active, since, until, admin, perks, member_perks }
  const overrides = new Map(); // user id -> active, from HEARTH_MEMBER_UPDATE
  let current = null; // the open page's redraw

  const isMember = (user) => {
    if (!user?.id) return false;
    if (app.state.me && user.id === app.state.me.id) return !!me?.active;
    if (overrides.has(user.id)) return overrides.get(user.id);
    if (user.hearth === true) return true;
    for (const g of app.state.guilds.values()) if (Array.isArray(g.hearth_member_ids) && g.hearth_member_ids.includes(user.id)) return true;
    return false;
  };
  const badge = () => h('span', { class: 'hearth-badge', role: 'img', title: 'Hearth member', 'aria-label': 'Hearth member' }, hearthMark(14));
  app.provide('nameBadge', (user) => (isMember(user) ? badge() : null));
  app.provide('limit', (key, base) => (me?.active && Number.isFinite(me.perks?.[key]) ? Math.max(base, me.perks[key]) : base));

  // Your own perks end on time; other people's marks refresh on their next update or the next load.
  let expiry = null;
  const apply = () => {
    clearTimeout(expiry);
    const left = me?.active ? Date.parse(me.until) - Date.now() : NaN;
    if (left > 0 && left < 2 ** 31 - 1) expiry = setTimeout(() => { if (me) { me = { ...me, active: false, perks: me.base_perks ?? me.perks }; apply(); } }, left + 1000);
    const input = app.composer?.input;
    if (input) input.maxLength = me?.active ? Math.max(2000, me.perks.messageLength) : 2000;
    app.rerender('messages'); app.rerender('members');
    current?.();
  };
  app.on('ready', (d) => { me = d?.hearth ?? null; overrides.clear(); apply(); });
  app.on('logout', () => { me = null; overrides.clear(); clearTimeout(expiry); });
  app.on('dispatch', (t, d) => {
    if (t === 'HEARTH_UPDATE' && d) { me = d; apply(); }
    else if (t === 'HEARTH_MEMBER_UPDATE' && d?.user_id) { overrides.set(d.user_id, !!d.active); app.rerender('messages'); app.rerender('members'); }
  });

  // ---- emoji from any space ----
  app.addSendTransform((draft) => {
    if (!me?.active || typeof draft.content !== 'string' || !draft.content.includes(':')) return draft;
    const ch = app.state.channels.get(draft.channelId);
    const hereGuild = ch?.guild_id ? app.state.guilds.get(ch.guild_id) : null;
    const here = new Set((hereGuild?.emojis ?? []).map((e) => e.name));
    const elsewhere = new Map();
    for (const g of app.state.guilds.values()) if (g !== hereGuild) for (const e of g.emojis ?? []) if (!elsewhere.has(e.name)) elsewhere.set(e.name, e.id);
    return elsewhere.size ? { ...draft, content: rewriteEmoji(draft.content, here, elsewhere) } : draft;
  });
  app.addInlineRule({
    id: 'hearth-emoji',
    pattern: TOKEN_RE,
    render(match, ctx) {
      const e = (ctx?.message?.hearth_emojis ?? []).find((x) => x && x.id === match[2] && x.name === match[1]);
      const url = e && safeUrl(e.url);
      if (!url) return h('span', { class: 'hearth-plain' }, `:${match[1]}:`);
      return h('img', { class: 'custom-emoji', src: url, alt: `:${match[1]}:`, title: `:${match[1]}:`, width: '22', height: '22', draggable: 'false' });
    },
  });

  // ---- the page ----
  app.addUserMenuItem({ id: 'hearth', label: 'Hearth', run: () => { openPage().catch((e) => { console.error('[parley]', e); app.toast(e?.message || 'Could not open Hearth.'); }); } });

  async function openPage() {
    me = await app.request('GET', '/api/users/@me/hearth');
    await app.dialog({
      title: 'Hearth', kicker: 'Membership', submitLabel: false, cancelLabel: 'Close',
      content: (box, dlg) => {
        dlg.classList.add('hearth-dlg');
        const body = h('div', { class: 'hearth-page' });
        box.append(body);
        const draw = () => { body.replaceChildren(...view()); };
        current = draw;
        dlg.addEventListener('close', () => { if (current === draw) current = null; }, { once: true });
        draw();
      },
    });
  }

  const errorLine = () => h('p', { class: 'form-error hearth-err', role: 'alert' });
  const busy = async (btn, err, fn) => {
    err.textContent = ''; btn.disabled = true;
    try { await fn(); } catch (e) { err.textContent = e?.message || 'Something went wrong. Try again.'; } finally { btn.disabled = false; }
  };

  function view() {
    const active = !!me?.active;
    const until = untilText(me?.until);
    const status = h('div', { class: 'hearth-status' + (active ? ' is-on' : '') },
      h('span', { class: 'hearth-big', 'aria-hidden': 'true' }, hearthMark(40)),
      h('div', null,
        h('p', { class: 'hearth-state' }, active ? 'You are a Hearth member' : 'You are not a member yet'),
        h('p', { class: 'hearth-sub' }, active ? `Until ${until}.` : 'Redeem a code from an admin of this server to join.')));
    const rows = perkRows(me.base_perks, me.member_perks);
    const table = h('table', { class: 'hearth-perks' },
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Perk'), h('th', { scope: 'col' }, 'Everyone'), h('th', { scope: 'col' }, 'Hearth'))),
      h('tbody', null, rows.map((r) => h('tr', null, h('th', { scope: 'row' }, r.label), h('td', null, r.base), h('td', { class: 'hearth-yes' }, r.member)))));

    const code = h('input', { class: 'input', name: 'hearth-code', type: 'text', placeholder: 'HEARTH-XXXX-XXXX-XXXX', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', 'aria-label': 'Hearth code', maxlength: 40 });
    const err = errorLine();
    const redeemBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, active ? 'Add time' : 'Redeem');
    const redeem = h('form', { class: 'hearth-redeem', onsubmit: (e) => {
      e.preventDefault();
      busy(redeemBtn, err, async () => {
        me = await app.request('POST', '/api/hearth/redeem', { code: code.value });
        app.toast(`You are a Hearth member until ${untilText(me.until)}.`);
        apply();
      });
    } }, h('label', { class: 'hearth-label', for: 'hearth-code-in' }, 'Have a code?'), h('div', { class: 'hearth-row' }, Object.assign(code, { id: 'hearth-code-in' }), redeemBtn), err);

    return [status, table, redeem, me.admin ? adminView() : null].filter(Boolean);
  }

  function adminView() {
    const wrap = h('section', { class: 'hearth-admin', 'aria-label': 'Admin' }, h('h3', { class: 'dlg-section' }, 'For admins'));
    const days = h('select', { class: 'input', 'aria-label': 'Days' }, [30, 90, 365].map((d) => h('option', { value: String(d) }, `${d} days`)));
    const count = h('input', { class: 'input hearth-count', type: 'number', min: '1', max: '20', value: '1', 'aria-label': 'How many codes' });
    const err = errorLine();
    const made = h('ul', { class: 'hearth-codes', 'aria-label': 'New codes' });
    const list = h('ul', { class: 'hearth-codes hearth-recent', 'aria-label': 'Recent codes' });
    const copy = async (text) => { try { await navigator.clipboard.writeText(text); app.toast('Copied.'); } catch { app.toast('Could not copy. Select the text and copy it by hand.'); } };
    const loadList = async () => {
      const codes = await app.request('GET', '/api/hearth/codes');
      list.replaceChildren(...codes.slice(0, 30).map((c) => h('li', { class: 'hearth-code is-' + c.state },
        h('code', null, c.code), h('span', { class: 'hearth-meta' }, `${c.days} days · ${c.state === 'redeemed' ? 'used by @' + c.redeemed_by : c.state}`),
        c.state === 'unused' && h('button', { class: 'btn btn-quiet', type: 'button', onclick: (e) => busy(e.currentTarget, err, async () => {
          await app.request('DELETE', `/api/hearth/codes/${encodeURIComponent(c.code)}`); await loadList();
        }) }, 'Revoke'))));
    };
    const makeBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Make codes');
    const make = h('form', { class: 'hearth-row', onsubmit: (e) => {
      e.preventDefault();
      busy(makeBtn, err, async () => {
        const codes = await app.request('POST', '/api/hearth/codes', { days: Number(days.value), count: Number(count.value) });
        made.replaceChildren(...codes.map((c) => h('li', { class: 'hearth-code' }, h('code', null, c.code))),
          h('li', null, h('button', { class: 'btn', type: 'button', onclick: () => copy(codes.map((c) => c.code).join('\n')) }, app.icon('copy'), codes.length > 1 ? 'Copy all' : 'Copy')));
        await loadList();
      });
    } }, days, count, makeBtn);
    const who = h('input', { class: 'input', type: 'text', placeholder: 'username', 'aria-label': 'Username', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', maxlength: 32 });
    const giveDays = h('select', { class: 'input', 'aria-label': 'Days to give' }, [30, 90, 365].map((d) => h('option', { value: String(d) }, `${d} days`)));
    const giveBtn = h('button', { class: 'btn', type: 'submit' }, 'Give');
    const give = h('form', { class: 'hearth-row', onsubmit: (e) => {
      e.preventDefault();
      busy(giveBtn, err, async () => {
        const r = await app.request('POST', '/api/hearth/grants', { username: who.value, days: Number(giveDays.value) });
        app.toast(`@${r.username} is a Hearth member until ${untilText(r.until)}.`);
        who.value = '';
      });
    } }, who, giveDays, giveBtn);
    wrap.append(h('p', { class: 'hearth-label' }, 'Make codes to hand out'), make, made,
      h('p', { class: 'hearth-label' }, 'Give Hearth to someone'), give, err, h('p', { class: 'hearth-label' }, 'Recent codes'), list);
    loadList().catch((e) => { err.textContent = e?.message || 'Could not load the codes.'; });
    return wrap;
  }
}
