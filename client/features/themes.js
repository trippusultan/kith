// Themes (FEATURES.md 3.15.13, client only): Graphite / Midnight / Daylight, message text size and compact spacing.
// The stored ids stay 'lamplight' and 'dusk' so earlier choices keep working; only the names people see changed.
// Choices live in localStorage and are applied as attributes on <html>; themes.css overrides the :root tokens under [data-theme].

export const KEY = 'parley.appearance';
export const THEMES = [['auto', 'Match my device'], ['lamplight', 'Graphite (dark)'], ['dusk', 'Midnight (deep blue)'], ['light', 'Daylight (light)']];
export const SIZES = [14, 15, 16, 17, 18];
export const DEFAULTS = { theme: 'auto', size: 15, compact: false };
// What each theme looks like, in the words Appearance shows under its preview.
const LOOKS = {
  auto: ['Match device', 'Graphite or Daylight, as your device is set'],
  lamplight: ['Graphite', 'Charcoal paper, yellow highlighter'],
  dusk: ['Midnight', 'Blue-black paper, mint highlighter'],
  light: ['Daylight', 'Warm white paper, olive ink'],
};

/** A stored or typed value cleaned up: unknown themes become "auto", the size is clamped to 14..18. */
export function parseAppearance(raw) {
  let v = raw;
  if (typeof raw === 'string') { try { v = JSON.parse(raw); } catch { v = null; } }
  if (!v || typeof v !== 'object') return { ...DEFAULTS };
  const size = Math.round(Number(v.size));
  return {
    theme: THEMES.some(([id]) => id === v.theme) ? v.theme : DEFAULTS.theme,
    size: Number.isFinite(size) ? Math.min(18, Math.max(14, size)) : DEFAULTS.size,
    compact: v.compact === true,
  };
}

/** The theme to paint: the chosen one, or (until the user picks) light when the device prefers it, else Graphite. */
export const resolveTheme = (theme, prefersLight) => (theme === 'auto' || !THEMES.some(([id]) => id === theme) ? (prefersLight ? 'light' : 'lamplight') : theme);

export function install(app) {
  app.loadStyle('features/themes.css');
  const { h } = app;
  const root = document.documentElement;
  const media = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: light)') : null;

  const read = () => { try { return parseAppearance(localStorage.getItem(KEY)); } catch { return { ...DEFAULTS }; } };
  const write = (a) => { try { localStorage.setItem(KEY, JSON.stringify(a)); } catch { /* storage unavailable: the choice lasts for this page only */ } };

  let saved = read();
  let shown = saved;
  function apply(a) {
    shown = a;
    root.dataset.theme = resolveTheme(a.theme, !!media?.matches);
    root.style.setProperty('--msg-size', a.size + 'px');
    root.toggleAttribute('data-compact', a.compact);
  }
  apply(saved);
  media?.addEventListener?.('change', () => apply(shown));

  // A theme's preview is a scrap of the transcript painted in that theme's own tokens: a rail, a few lines, one highlighted word.
  const page = (id) => h('span', { class: 'ap-page theme-scope', 'data-theme': id },
    h('span', { class: 'ap-rail' }),
    h('span', { class: 'ap-lines' },
      h('span', { class: 'ap-row' }, h('span', { class: 'ap-bar ap-name' }), h('span', { class: 'ap-bar ap-time' })),
      h('span', { class: 'ap-row' }, h('span', { class: 'ap-bar ap-text' }), h('span', { class: 'ap-bar ap-mark' })),
      h('span', { class: 'ap-row' }, h('span', { class: 'ap-bar ap-text ap-short' }))));
  const swatch = (id) => (id === 'auto'
    ? h('span', { class: 'ap-swatch ap-split' }, page('lamplight'), page('light'))
    : h('span', { class: 'ap-swatch' }, page(id)));
  const aa = (n) => { const el = h('span', { class: 'ap-aa' }, 'Aa'); el.style.fontSize = n + 'px'; return el; };
  // The sample the dialog's choices act on: the transcript itself, at the chosen size and spacing.
  const sample = () => h('div', { class: 'ap-sample', 'aria-hidden': 'true' },
    h('span', { class: 'ap-sample-av' }, 'MO'),
    h('div', { class: 'ap-sample-body' },
      h('div', { class: 'ap-sample-head' }, h('b', null, 'mira'), h('time', null, '09:44')),
      h('p', null, 'garden if it’s dry, hall if it rains?'),
      h('p', null, 'either way, bring the ', h('span', { class: 'hl' }, 'folding chairs'), '.')));

  app.addUserMenuItem({
    id: 'appearance', label: 'Appearance',
    run: async () => {
      let dlg = null;
      const preview = () => {
        const q = (n) => dlg.querySelector(`[name="${n}"]:checked`) || dlg.querySelector(`[name="${n}"]`);
        apply(parseAppearance({ theme: q('theme').value, size: q('size').value, compact: q('compact').checked }));
      };
      const result = await app.dialog({
        title: 'Appearance', submitLabel: 'Save',
        fields: [
          { name: 'theme', label: 'Theme', type: 'choice', value: saved.theme,
            options: THEMES.map(([value]) => ({ value, label: LOOKS[value][0], hint: LOOKS[value][1], preview: swatch(value) })) },
          { name: 'size', label: 'Message text', type: 'choice', style: 'segments', value: saved.size,
            options: SIZES.map((n) => ({ value: n, label: n + ' px', preview: aa(n) })) },
          { name: 'compact', label: 'Compact spacing', hint: 'Less room between messages, more of the conversation on screen.', type: 'checkbox', value: saved.compact },
        ],
        content: (box, d) => {
          dlg = d;
          d.classList.add('ap-dlg');
          d.addEventListener('input', preview);
          d.addEventListener('change', preview);
          box.append(h('h3', { class: 'dlg-section' }, 'Preview'), sample(),
            h('p', { class: 'field-hint ap-note' }, 'Changes show as you make them. Cancel puts everything back.'));
        },
      });
      if (result) { saved = parseAppearance(result); write(saved); }
      apply(saved);
    },
  });
}
