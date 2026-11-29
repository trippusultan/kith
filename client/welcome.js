// Pages and drawings in the language of Kith's mark: two voices and the common ground between them.
// The welcome (no space yet) is one voice: your bubble calling toward a second that is only a dashed outline, the
// overlap marked but empty. The direct-message pages draw the pair: two solid bubbles, the overlap filled with the
// accent. Small glyphs for the "ways in" use the same three paths at row size.
import { h, icon } from './dom.js';
import { PATHS, GEOMETRY } from './brand.js';

const NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}, ...kids) => {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  el.append(...kids);
  return el;
};
const initialsText = (x, y, text) => svgEl('text', { class: 'wa-initials', x, y }, text);

/**
 * The mark as a construction drawing, the same language as the loading figure (client/loading.js): a rule through
 * both centres, compass centres, ticks where the circles cross. `mode` 'alone': your bubble inked with your initials;
 * the other is still being drawn, a pencil outline a compass arm keeps tracing, the overlap ticked but empty.
 * 'pair': both bubbles inked with both sets of initials, the overlap filled with the accent like a highlighter.
 */
export function markArt({ you, them = '', mode = 'alone', label, cls = '' }) {
  const [lx, cy] = GEOMETRY.left; const [rx] = GEOMETRY.right; const r = GEOMETRY.r;
  const dy = Math.sqrt(r * r - ((rx - lx) / 2) ** 2); // the circles cross at x = 24, cy ± dy
  const cross = (x) => `M${x - 1.6} ${cy}h3.2M${x} ${cy - 1.6}v3.2`;
  const tick = (y) => `M22.6 ${y.toFixed(2)}h2.8M24 ${(y - 1.4).toFixed(2)}v2.8`;
  const ink = (cls2, d) => svgEl('path', { class: cls2, d, pathLength: 1 });
  const kids = [ink('wa-rule', 'M-1 22H49')];
  if (mode === 'alone') {
    kids.push(svgEl('path', { class: 'wa-other', d: PATHS.right }));
    // the compass, still drawing the other voice: an arm from its centre with the lead at the tip
    kids.push(svgEl('g', { transform: `translate(${rx} ${cy})` }, svgEl('g', { class: 'wa-arm' },
      svgEl('path', { d: `M0 0H${r}` }), svgEl('circle', { class: 'wa-lead', cx: r, cy: 0, r: 0.75 }))));
    kids.push(svgEl('path', { class: 'wa-centre wa-centre-other', d: cross(rx) }));
    // your compass centre under your bubble: seen while the outline inks, covered once it fills, clear of your initials
    kids.push(svgEl('path', { class: 'wa-centre', d: cross(lx) }), ink('wa-you', PATHS.left));
    kids.push(svgEl('path', { class: 'wa-lens', d: PATHS.lens }));   // the ground you will share, marked but empty
    kids.push(svgEl('path', { class: 'wa-tick', d: tick(cy - dy) + tick(cy + dy) }));
    kids.push(initialsText(lx - 3.5, cy + 0.2, you));
  } else {
    kids.push(svgEl('path', { class: 'wa-centre', d: cross(lx) + cross(rx) }), ink('wa-you', PATHS.left), ink('wa-them', PATHS.right));
    kids.push(svgEl('path', { class: 'wa-shared', d: PATHS.lens }));  // the common ground, drawn over both
    kids.push(svgEl('path', { class: 'wa-tick', d: tick(cy - dy) + tick(cy + dy) }));
    // each voice's initials sit in the part of its bubble that is only its own, clear of the shared lens
    kids.push(initialsText(lx - 6, cy + 0.2, you), initialsText(rx + 6, cy + 0.2, them));
  }
  return svgEl('svg', { class: ('welcome-art ' + cls).trim(), viewBox: '2 4 44 37', role: 'img', 'aria-label': label, 'data-mode': mode }, ...kids);
}

/** Row-size glyphs in the mark's vocabulary: 'start' make something, 'join' step into one, 'resume' a shared thread,
 *  'friend' common ground without a space, 'group' more than two voices, 'none' nobody there yet. */
export function markGlyph(kind) {
  const p = (d, cls) => svgEl('path', { d, class: cls });
  const parts = {
    start: () => [p(PATHS.right, 'wg-dash'), p(PATHS.left, 'wg-solid'), p('M30 18.5v7M26.5 22h7', 'wg-plus')],
    join: () => [p(PATHS.right, 'wg-solid'), p(PATHS.left, 'wg-dash'), p(PATHS.lens, 'wg-lens')],
    resume: () => [p(PATHS.right, 'wg-solid'), p(PATHS.left, 'wg-solid'), p(PATHS.lens, 'wg-lens')],
    friend: () => [p(PATHS.right, 'wg-solid'), p(PATHS.left, 'wg-solid'), p(PATHS.lens, 'wg-lens-open')],
    group: () => [svgEl('circle', { class: 'wg-dash', cx: 24, cy: 12, r: 7 }), p(PATHS.right, 'wg-solid'), p(PATHS.left, 'wg-solid'), p(PATHS.lens, 'wg-lens')],
    none: () => [p(PATHS.right, 'wg-dash'), p(PATHS.left, 'wg-dash')],
  }[kind];
  return svgEl('svg', { class: 'way-glyph', viewBox: '3 4 42 36', 'aria-hidden': 'true', 'data-glyph': kind }, ...(parts ? parts() : []));
}

/**
 * A quiet page in the welcome layout: a drawing, a mono line of facts, a heading, copy, and numbered ways in.
 * ways: [{ kind, title, desc, run, data }]; `kind` picks the glyph and `data` (default `kind`) lands on data-way.
 */
export function quietPage({ id, art, kicker = [], title, copy, ways = [], cls = '' }) {
  const way = (w, i) => h('button', { class: 'way', type: 'button', 'data-way': w.data || w.kind, onclick: w.run },
    h('span', { class: 'way-n' }, String(i + 1).padStart(2, '0')), markGlyph(w.kind),
    h('span', { class: 'way-text' }, h('span', { class: 'way-title' }, w.title), h('span', { class: 'way-desc' }, w.desc)),
    h('span', { class: 'way-go', 'aria-hidden': 'true' }, icon('down')));
  return h('section', { class: ('welcome ' + cls).trim(), 'aria-labelledby': id },
    art,
    kicker.length > 0 && h('p', { class: 'welcome-kicker' }, kicker.map((k) => h('span', null, k))),
    h('h3', { class: 'welcome-title', id }, title),
    copy && h('p', { class: 'welcome-copy' }, copy),
    ways.length > 0 && h('div', { class: 'ways' }, ways.map(way)));
}

/** The welcome before any space. `who` is the reader's display name, `initials` their avatar letters. */
export function welcomePage({ who, initials, start, join }) {
  return quietPage({
    id: 'welcome-title',
    art: markArt({ you: initials, label: 'Your speech bubble on its own, calling toward an empty one: the common ground between them is still to be found.' }),
    kicker: ['1 voice', '0 spaces'],
    title: 'Every space starts with one voice.',
    copy: `Right now it is just you, ${who}. Open a space and invite your people in, or follow an invite into one that is already talking.`,
    ways: [
      { kind: 'start', title: 'Start a space', desc: 'Name it, share the invite, and be its first voice.', run: start },
      { kind: 'join', title: 'Join with an invite', desc: 'Paste the code someone sent you, like k3Jd9aQz.', run: join },
    ],
  });
}

/** What a list will hold, drawn as ghosts while it is empty; only the caption is read out.
 *  rows: [[name, iconName | 'person']]. */
export function ghostList({ head, rows, note, cls = '' }) {
  return h('div', { class: ('ghost ' + cls).trim() },
    h('ul', { class: 'ghost-list', 'aria-hidden': 'true' },
      head && h('li', { class: 'ghost-head' }, head),
      rows.map(([name, kind]) => h('li', { class: 'ghost-row' },
        kind === 'person' ? h('span', { class: 'ghost-face' }) : icon(kind), h('span', null, name)))),
    h('p', { class: 'ghost-note' }, note));
}

/** The channel list of a space, as ghosts while there is no space. */
export const ghostChannels = () => ghostList({
  head: 'channels',
  rows: [['general', 'hash'], ['introductions', 'hash'], ['reading-list', 'hash'], ['lounge', 'speaker']],
  note: 'A space’s channels are listed here. Start or join one and they fill in.',
});
