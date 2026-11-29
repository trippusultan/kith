// Waiting, drawn in the mark's own language. Nothing here says "Loading…" on its own:
//  - draft(caption): the mark constructed like a drawing (index.html holds the original; this clones it), for the boot
//    screen and the first sync: a construction rule, two compass circles gliding in until they sit one radius apart,
//    ticks where they cross, a highlighter sweeping the lens, then a slow breathing rest.
//  - ruled(kind, label): rows inked in like ruled lines, with a slow highlighter pass, for a list that is fetching.
//  - waiting(label): the mark in miniature, two circles meeting, for a small wait (older messages, a panel).
// Every one carries a status a screen reader announces; the drawings are aria-hidden. Under reduced motion the global
// rule in style.css stops every animation, and each drawing is written so its resting state is the finished one.

const NS = 'http://www.w3.org/2000/svg';
let original = null; // the boot figure from index.html, kept once the app replaces #root

/** Keep the static boot figure before the app replaces #root (call once, at start-up). */
export function keepDraft(doc = document) {
  if (!original) original = doc.querySelector('#root .draft')?.cloneNode(true) || null;
  return !!original;
}

/** A fresh copy of the constructed mark, with a caption under it that names the wait. */
export function draft(h, caption, { cls = '' } = {}) {
  const art = original ? original.cloneNode(true) : null;
  return h('div', { class: 'boot' + (cls ? ' ' + cls : '') }, art, h('p', { class: 'boot-caption', role: 'status' }, caption));
}

// The rows each kind of list draws while it fetches: [line widths in % of the row] per row. Hand-set rather than random,
// so the page does not shimmer into a new shape on every repaint, and so it reads like a real list, not a barcode.
export const SHAPES = {
  messages: [[{ name: 18 }, 62, 41], [{ name: 12 }, 74], [{ name: 22 }, 55, 68, 30], [{ name: 15 }, 47]],
  channels: [[40], [58], [33], [49], [27]],
  members: [[{ dot: 1 }, 46], [{ dot: 1 }, 31], [{ dot: 1 }, 52], [{ dot: 1 }, 38]],
  rows: [[38, 64], [52, 40], [29, 58]],
};

/** Ruled skeleton rows for `kind`, with a status naming what is coming (none when `label` is empty: another status on
 * the page already speaks for this wait). The rows are decoration: aria-hidden. */
export function ruled(h, kind, label) {
  const shape = SHAPES[kind] || SHAPES.rows;
  let n = 0; // a running index, so the rows ink in one after another
  const rows = shape.map((row) => {
    const head = typeof row[0] === 'object' ? row[0] : null;
    const lead = n; // the face and the name ink first, then the lines under them
    const name = head && head.name ? h('span', { class: 'ruled-line ruled-name', style: `--w:${head.name}%;--i:${n++}` }) : null;
    const lines = (head ? row.slice(1) : row).map((w) => h('span', { class: 'ruled-line', style: `--w:${w}%;--i:${n++}` }));
    if (kind === 'messages') {
      return h('div', { class: 'ruled-row ruled-msg' }, h('span', { class: 'ruled-face', style: `--i:${lead}` }),
        h('div', { class: 'ruled-lines' }, name, lines));
    }
    if (head && head.dot) return h('div', { class: 'ruled-row' }, h('span', { class: 'ruled-face ruled-small', style: `--i:${lead}` }), h('div', { class: 'ruled-lines' }, lines));
    return h('div', { class: 'ruled-row' }, h('div', { class: 'ruled-lines' }, lines));
  });
  return h('div', { class: 'ruled ruled-' + kind },
    label ? h('span', { class: 'sr', role: 'status' }, label) : null,
    h('div', { class: 'ruled-sheet', 'aria-hidden': 'true' }, rows));
}

/** The miniature: two circles meeting, their lens lit, beside a mono caption. */
export function waiting(h, label, { cls = '' } = {}) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 36 24');
  svg.setAttribute('class', 'wait-mark');
  svg.setAttribute('aria-hidden', 'true');
  const path = (cls2, d) => { const p = document.createElementNS(NS, 'path'); p.setAttribute('class', cls2); p.setAttribute('d', d); return p; };
  // circles of radius 8 whose centres end 8 apart (the mark's proportion), lens between them
  svg.append(
    path('wait-lens', 'M18 5.07A8 8 0 0 1 18 18.93A8 8 0 0 1 18 5.07Z'),
    path('wait-voice wait-left', 'M22 12A8 8 0 1 1 6 12A8 8 0 1 1 22 12Z'),
    path('wait-voice wait-right', 'M30 12A8 8 0 1 1 14 12A8 8 0 1 1 30 12Z'));
  return h('p', { class: 'wait' + (cls ? ' ' + cls : ''), role: 'status' }, svg, h('span', { class: 'wait-text' }, label));
}
