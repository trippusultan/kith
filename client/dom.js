// DOM builder and UI primitives (toast, dialog, popover menu, stylesheet loader). Text always goes through text nodes, never HTML parsing.
import { errText } from './state.js';
import { apiUrl } from './server.js';

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) { if (typeof v === 'function') el.addEventListener(k.slice(2), v); } // never an inline-handler attribute
    else if (k === 'class') el.className = v;
    // server media (/api/attachments/..., avatars, emoji) is fetched from the server even when the page is hosted elsewhere
    else if (k === 'src' || k === 'href' || k === 'poster') el.setAttribute(k, apiUrl(String(v)));
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, kids);
  return el;
}

function append(el, kids) {
  for (const k of kids) {
    if (k == null || k === false) continue;
    if (Array.isArray(k)) append(el, k);
    else el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}

const ICONS = {
  plus: 'M12 5v14M5 12h14',
  github: 'M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.4 5.4 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4M9 18c-4.51 2-5-2-7-2',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  logout: 'M9 4H5v16h4M16 8l4 4-4 4M20 12H9',
  edit: 'M4 20h4L19 9l-4-4L4 16v4zM13 7l4 4',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  copy: 'M9 9h11v11H9zM5 15V4h11',
  hash: 'M5 9h14M5 15h14M10 4L8 20M16 4l-2 16',
  down: 'M12 5v14M6 13l6 6 6-6',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  speaker: 'M4 9v6h4l5 4V5L8 9H4zM16.5 9a4 4 0 0 1 0 6M19 6.5a8 8 0 0 1 0 11',
  at: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM16 12v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1',
  close: 'M6 6l12 12M18 6L6 18',
  chev: 'M6 9l6 6 6-6',
  invite: 'M15 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M8.5 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM19 8v6M22 11h-6',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M5.6 18.4l1.8-1.8M16.6 7.4l1.8-1.8',
  folder: 'M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z',
  calendar: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  shield: 'M12 3l7.5 3v5.5c0 4.4-3.1 8.3-7.5 9.5-4.4-1.2-7.5-5.1-7.5-9.5V6z',
  smile: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01',
  sticker: 'M4 4h16v9l-7 7H4zM13 20v-7h7',
  door: 'M6 21V4h10v17M3 21h18M13 12.5h.01',
  filter: 'M4 5h16l-6.2 7.2V18l-3.6 2v-7.8z',
  list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  ban: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM5.6 5.6l12.8 12.8',
  bell: 'M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15zM10 21h4',
  'bell-off': 'M8.5 5.6A6 6 0 0 1 18 11v4M6 11v5l-1.5 2H16M10 21h4M3 3l18 18',
  leave: 'M14 4h5v16h-5M10 8l-4 4 4 4M6 12h10',
  palette: 'M12 3a9 9 0 0 0 0 18c1.2 0 1.6-.8 1.6-1.6 0-1.1-.9-1.4-.9-2.4 0-.9.7-1.5 1.7-1.5H17a4 4 0 0 0 4-4C21 6.8 17 3 12 3zM7.5 11.5h.01M9.5 7.5h.01M14.5 7.5h.01',
  user: 'M19 20v-1a4.5 4.5 0 0 0-4.5-4.5h-5A4.5 4.5 0 0 0 5 19v1M12 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z',
  lock: 'M6 11h12v10H6zM8.5 11V7.5a3.5 3.5 0 0 1 7 0V11',
  code: 'M8.5 8L4 12l4.5 4M15.5 8L20 12l-4.5 4M13.5 5l-3 14',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
  monitor: 'M3.5 5h17v11h-17zM9 20h6M12 16v4',
  phone: 'M7.5 3h9v18h-9zM11 18h2',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  up: 'M12 19V5M6 11l6-6 6 6',
  plug: 'M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0V8zM12 17v4',
  unlock: 'M6 11h12v10H6zM8.5 11V7.5a3.5 3.5 0 0 1 6.8-1.2',
  members: 'M15 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M8.5 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM22 19v-1a4 4 0 0 0-3-3.9M15.5 4.2a3.5 3.5 0 0 1 0 6.6',
};

/** Register (or replace) a named icon from an SVG path `d` string (24x24 box, stroked). */
export function addIcon(name, pathD) {
  if (typeof name === 'string' && name && typeof pathD === 'string') ICONS[name] = pathD;
}

export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'icon');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', ICONS[name] || '');
  svg.append(p);
  return svg;
}

/** An icon given as a registered name or as a ready-made node. */
export const iconOf = (x) => (x instanceof Node ? x : icon(x));

/* ---------- toasts ---------- */

// The host is a manual popover so toasts sit in the top layer, above any open modal dialog.
function raise(el) {
  try { if (el.matches(':popover-open')) el.hidePopover(); el.showPopover(); } catch { /* popover API unavailable */ }
}

export function toast(text, { sticky = false } = {}) {
  const host = document.getElementById('toasts');
  if (!host) return;
  const el = h('div', { class: 'toast' }, String(text));
  host.append(el);
  raise(host);
  setTimeout(() => el.remove(), sticky ? 12000 : 4500);
}

/** Run a click handler that may throw or return a rejected promise: failures become a toast, not an unhandled rejection. */
export function attempt(fn) {
  const report = (e) => {
    console.error('[parley]', e);
    if (!e || !e.toasted) toast(errText(e));
  };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') r.then(undefined, report);
  } catch (e) { report(e); }
}

/* ---------- dialog ---------- */

let dlgSeq = 0;

function fieldInput(f, id) {
  const type = f.type || 'text';
  let el;
  if (type === 'choice') {
    // A radio group drawn as cards (style 'cards') or a segmented strip (style 'segments'); each option may bring a preview node.
    el = h('div', { id, class: 'choice choice-' + (f.style || 'cards'), role: 'radiogroup', 'aria-labelledby': id + '-label' },
      (f.options || []).map((o, i) => {
        const radio = h('input', { type: 'radio', name: f.name, value: o.value, id: `${id}-${i}`, class: 'choice-input' });
        radio.checked = String(o.value) === String(f.value);
        return h('label', { class: 'choice-opt', for: radio.id }, radio,
          o.preview && h('span', { class: 'choice-preview', 'aria-hidden': 'true' }, o.preview),
          h('span', { class: 'choice-text' }, h('span', { class: 'choice-label' }, o.label), o.hint && h('span', { class: 'choice-hint' }, o.hint)));
      }));
    if (!el.querySelector(':checked')) el.querySelector('input')?.setAttribute('checked', '');
    return el;
  }
  if (type === 'select') {
    el = h('select', { id, name: f.name }, (f.options || []).map((o) => {
      const opt = typeof o === 'string' ? { value: o, label: o } : o;
      return h('option', { value: opt.value }, opt.label ?? opt.value);
    }));
  } else if (type === 'textarea') {
    el = h('textarea', { id, name: f.name, rows: f.rows || 4, maxlength: f.maxlength, placeholder: f.placeholder, readonly: f.readonly, spellcheck: f.spellcheck === false ? 'false' : null });
  } else if (type === 'checkbox') {
    el = h('input', { id, name: f.name, type: 'checkbox', role: 'switch', class: 'switch' });
    el.checked = !!f.value;
    return el;
  } else {
    const code = f.variant === 'code';
    el = h('input', {
      id, name: f.name, type: type === 'password' || type === 'datetime-local' ? type : 'text', maxlength: f.maxlength, placeholder: f.placeholder, readonly: f.readonly,
      min: f.min, max: f.max, required: f.required,
      autocomplete: f.autocomplete || (code ? 'one-time-code' : 'off'), inputmode: f.inputmode || (code ? 'numeric' : null),
      class: code ? 'input-code' : null, autocapitalize: 'off', spellcheck: 'false',
    });
  }
  if (f.value != null) el.value = String(f.value);
  return el;
}

/**
 * dialog({ title, text, fields, submitLabel, cancelLabel, danger, lead, content, onSubmit }) -> Promise of { [field.name]: value } or null.
 * fields: [{ name, label, type: 'text'|'textarea'|'select'|'checkbox'|'password'|'datetime-local'|'choice', value, options, placeholder, maxlength, readonly,
 *   min, max, required (text-like inputs),
 *   hint, section, autocomplete, inputmode, variant: 'code', style: 'cards'|'segments'|'rows' (choice) }].
 *   A field's `section` starts a ruled section heading where it changes; `hint` is a line under the field, tied to it for screen readers.
 *   choice options: { value, label, hint, preview } (preview: a node drawn in the option).
 * lead: a node, or fn(container, dlg), shown above the fields. content: the same, shown under them.
 * kicker: a mono line over the title, as the settings sheets head their subject; with it the dialog takes the sheet look
 *   (ruled fields under mono labels, a word for Cancel). tile: an icon name or a node for the square beside the title.
 * A text field's `prefix` ('#', '@') is drawn inside its rule, before what is typed.
 * submitLabel false hides the submit button (info dialog).
 * onSubmit(values) may be async and may throw: its message is shown inside the dialog and the dialog stays open.
 */
export function dialog({ title, text, fields = [], submitLabel, submit = 'OK', cancelLabel, cancel = 'Cancel', danger = false, lead, content, onSubmit, kicker, tile } = {}) {
  const label = submitLabel === undefined ? submit : submitLabel;
  const uid = 'dlg' + (++dlgSeq);
  return new Promise((resolve) => {
    const err = h('p', { class: 'form-error', role: 'alert' });
    const inputs = fields.map((f, i) => {
      const el = fieldInput(f, `${uid}-${f.name}`);
      if (i === 0 && !f.readonly && f.type !== 'choice') el.setAttribute('autofocus', '');
      return el;
    });
    const ok = label === false ? null : h('button', { class: 'btn ' + (danger ? 'btn-danger' : 'btn-primary'), type: 'submit' }, label);
    let result = null;
    const extra = h('div', { class: 'dlg-content' });
    const before = h('div', { class: 'dlg-lead' });
    const fieldNodes = fields.flatMap((f, i) => {
      const fid = `${uid}-${f.name}`;
      const hint = f.hint && h('span', { class: 'field-hint', id: fid + '-hint' }, f.hint);
      if (hint && f.type !== 'choice') inputs[i].setAttribute('aria-describedby', fid + '-hint');
      const node = f.type === 'checkbox'
        ? h('label', { class: 'field field-check', for: fid }, h('span', { class: 'field-check-text' }, h('span', null, f.label), hint), inputs[i])
        : f.type === 'choice'
          ? h('div', { class: 'field field-choice' }, h('span', { id: fid + '-label' }, f.label), inputs[i], hint)
          : h('label', { class: 'field', for: fid }, h('span', null, f.label), f.type === 'select' ? h('span', { class: 'select' }, inputs[i])
            : f.prefix ? h('span', { class: 'field-affix' }, h('span', { class: 'affix', 'aria-hidden': 'true' }, f.prefix), inputs[i]) : inputs[i], hint);
      const head = f.section && f.section !== fields[i - 1]?.section && h('h3', { class: 'dlg-section' }, f.section);
      return head ? [head, node] : [node];
    });
    const sheet = !!kicker;
    const head = sheet
      ? h('div', { class: 'dlg-head' },
        tile && h('span', { class: 'st-tile dlg-tile', 'aria-hidden': 'true' }, typeof tile === 'string' ? icon(tile) : tile),
        h('div', { class: 'dlg-head-text' }, h('span', { class: 'st-kicker' }, kicker), h('h2', { id: uid + '-title' }, title)))
      : h('h2', { id: uid + '-title' }, title);
    const dlg = h('dialog', { class: 'dlg' + (sheet ? ' dlg-sheet' : '') + (sheet && danger ? ' dlg-danger' : ''), 'aria-labelledby': uid + '-title' },
      h('form', {
        method: 'dialog',
        onsubmit: async (e) => {
          e.preventDefault();
          const values = Object.fromEntries(fields.map((f, i) => {
            const el = inputs[i];
            if (f.type === 'checkbox') return [f.name, el.checked];
            if (f.type === 'choice') return [f.name, el.querySelector('input:checked')?.value ?? ''];
            return [f.name, f.type === 'select' || f.type === 'password' ? el.value : el.value.trim()];
          }));
          if (ok) ok.disabled = true;
          err.textContent = '';
          try {
            if (onSubmit) await onSubmit(values);
            result = values;
            dlg.close();
          } catch (ex) {
            err.textContent = errText(ex);
            if (ok) ok.disabled = false;
          }
        },
      },
      head,
      text && h('p', { class: 'dlg-text' }, text),
      before, fieldNodes, extra, err,
      h('div', { class: 'dlg-actions' },
        h('button', { class: sheet ? 'st-word dlg-cancel' : 'btn', type: 'button', onclick: () => dlg.close() }, cancelLabel ?? (ok ? cancel : 'Close')), ok)));
    // A click closes only when both the press and the release landed on the backdrop, so dragging a text selection out of a field is safe.
    const outside = (e) => {
      const r = dlg.getBoundingClientRect();
      return e.target === dlg && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
    };
    let pressedOutside = false;
    dlg.addEventListener('pointerdown', (e) => { pressedOutside = outside(e); });
    dlg.addEventListener('click', (e) => { if (pressedOutside && outside(e)) dlg.close(); pressedOutside = false; });
    dlg.addEventListener('close', () => { dlg.remove(); resolve(result); });
    document.body.append(dlg);
    for (const [part, box] of [[lead, before], [content, extra]]) {
      if (typeof part === 'function') {
        try { const made = part(box, dlg); if (made instanceof Node) box.append(made); } catch (e) { console.error('[parley]', e); }
      } else if (part) box.append(part);
    }
    dlg.showModal();
    inputs.find((i) => i.hasAttribute('readonly'))?.select();
  });
}

/**
 * confirm({ title, text, confirmLabel, danger, kicker, tile }) -> Promise<boolean>. Always in the sheet look: the kicker says
 * what is being decided ('are you sure' when the caller names nothing), the tile what it is about.
 */
export function confirmDialog({ title, text, confirmLabel = 'Confirm', danger = false, kicker, tile } = {}) {
  return dialog({ title, text, submitLabel: confirmLabel, danger, kicker: kicker || 'are you sure', tile }).then((r) => r !== null);
}

/* ---------- popover menu ---------- */

let open = null; // { close }
let lastDismiss = null; // { anchor, at }: an outside press that closed a menu, so the same anchor's click does not reopen it

export function closeMenu() { open?.close(); }

/**
 * menu(anchor, items, { title }) where items are { label, icon, hint, danger, disabled, run, section, sectionLabel }.
 * `anchor` is an element or a point { x, y } (context menu). A change of `section` starts a new group, headed by its
 * `sectionLabel` when there is one; `title` names the whole menu. If any item has an icon, every row keeps the icon column.
 * Closes on Escape, outside press, scroll, resize or choosing an item. Returns { close() } or null when there is nothing to show.
 */
export function menu(anchor, items, { title } = {}) {
  const list = (items || []).filter((it) => it && it.label != null);
  const recent = lastDismiss;
  lastDismiss = null;
  if (recent && recent.anchor === anchor && Date.now() - recent.at < 400) return null;
  closeMenu();
  if (!list.length) return null;

  const isEl = anchor instanceof Element;
  const opener = isEl ? anchor : null;
  const iconed = list.some((it) => it.icon);
  const buttons = list.map((it) => h('button', {
    class: 'menu-item' + (it.danger ? ' danger' : ''), type: 'button', role: 'menuitem', disabled: it.disabled,
    onclick: () => { close(true); if (it.run) attempt(() => it.run()); },
  }, iconed && (it.icon ? iconOf(it.icon) : h('span', { class: 'icon', 'aria-hidden': 'true' })),
  h('span', { class: 'menu-text' }, it.label), it.hint && h('span', { class: 'menu-hint' }, it.hint)));
  // Items may carry a `section`: each run of one section is a group, split from the last by a rule and headed by its label.
  const groups = [];
  list.forEach((it, i) => {
    if (i === 0 || (it.section !== undefined && it.section !== list[i - 1].section)) {
      groups.push(h('div', { class: 'menu-group', role: 'group', 'aria-label': it.sectionLabel || null },
        it.sectionLabel && h('div', { class: 'menu-head', 'aria-hidden': 'true' }, it.sectionLabel)));
    }
    groups[groups.length - 1].append(buttons[i]);
  });
  const el = h('div', { class: 'menu' + (iconed ? ' menu-iconed' : ''), role: 'menu', popover: 'manual', 'aria-label': title || null },
    title && h('div', { class: 'menu-title', 'aria-hidden': 'true' }, title), groups);
  // Inside an open modal dialog the rest of the page is inert, so the menu must live in that dialog.
  ((isEl && anchor.closest('dialog[open]')) || document.body).append(el);
  raise(el);

  const r = isEl ? anchor.getBoundingClientRect() : { left: anchor?.x ?? 0, right: anchor?.x ?? 0, top: anchor?.y ?? 0, bottom: anchor?.y ?? 0 };
  const w = el.offsetWidth;
  const hgt = el.offsetHeight;
  el.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px';
  el.style.top = (r.bottom + 4 + hgt > innerHeight - 8 ? Math.max(8, r.top - hgt - 4) : r.bottom + 4) + 'px';

  const move = (to) => {
    const enabled = buttons.filter((b) => !b.disabled);
    if (!enabled.length) return;
    const i = enabled.indexOf(document.activeElement);
    enabled[to === 'first' ? 0 : to === 'last' ? enabled.length - 1 : (i + to + enabled.length) % enabled.length].focus();
  };
  const onDown = (e) => {
    if (el.contains(e.target)) return;
    lastDismiss = { anchor, at: Date.now() };
    close(false);
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Home') { e.preventDefault(); move('first'); }
    else if (e.key === 'End') { e.preventDefault(); move('last'); }
    else if (e.key === 'Tab') close(false);
  };
  const onAway = (e) => { if (!(e.target instanceof Node) || !el.contains(e.target)) close(false); };
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('scroll', onAway, true);
  addEventListener('resize', onAway);
  addEventListener('blur', onAway);

  function close(restoreFocus) {
    if (open !== handle) return;
    open = null;
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('scroll', onAway, true);
    removeEventListener('resize', onAway);
    removeEventListener('blur', onAway);
    const hadFocus = el.contains(document.activeElement);
    el.remove();
    if ((restoreFocus || hadFocus) && opener && opener.isConnected) opener.focus();
  }
  const handle = { close: () => close(true) };
  open = handle;
  move('first');
  return handle;
}

/* ---------- stylesheets ---------- */

const styles = new Map();

/** loadStyle('features/<name>.css') -> Promise<boolean>; each same-origin stylesheet is added once. */
export function loadStyle(href) {
  let url;
  try { url = new URL(href, document.baseURI); } catch { return Promise.resolve(false); }
  if (url.origin !== location.origin) return Promise.resolve(false);
  if (styles.has(url.href)) return styles.get(url.href);
  const p = new Promise((resolve) => {
    const link = h('link', { rel: 'stylesheet', href: url.href });
    link.addEventListener('load', () => resolve(true));
    link.addEventListener('error', () => { link.remove(); styles.delete(url.href); resolve(false); });
    document.head.append(link);
  });
  styles.set(url.href, p);
  return p;
}
