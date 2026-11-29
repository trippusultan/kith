// The Kith mark: two speech bubbles leaning into each other. Where they overlap is the one place both voices
// share, the common ground that makes people kith, so only that lens carries the accent. Everything that shows
// the mark (the rail, sign-in, the favicon) draws these paths; test/client/brand.test.js keeps them in step.

const R = 12;
export const GEOMETRY = { r: R, left: [18, 22], right: [30, 22], viewBox: '0 0 48 48' };

// Each bubble is its circle with the arc between two angles replaced by a tail; the tails point away from each other.
export const PATHS = {
  // left circle, open between 110° and 150°, tail tip at (6, 37)
  left: 'M13.9 33.28A12 12 0 1 0 7.61 28L6 37Z',
  // right circle, mirrored: open between 70° and 30°, tail tip at (42, 37)
  right: 'M34.1 33.28A12 12 0 1 1 40.39 28L42 37Z',
  // the lens: both circles cross at x = 24, y = 22 ± sqrt(12² - 6²)
  lens: 'M24 11.61A12 12 0 0 1 24 32.39A12 12 0 0 1 24 11.61Z',
};

const NS = 'http://www.w3.org/2000/svg';

/**
 * The mark as an inline SVG. Bubbles take `currentColor`, the lens takes --accent, so the mark follows the theme.
 * `stroke` is in 48-unit space: thicker strokes keep the mark legible at small sizes.
 */
export function brandMark({ cls = 'brand-mark', stroke = 3, title } = {}) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', GEOMETRY.viewBox);
  svg.setAttribute('class', cls);
  if (title) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', title);
  } else svg.setAttribute('aria-hidden', 'true');
  const path = (d, attrs) => {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    for (const [k, v] of Object.entries(attrs)) p.setAttribute(k, v);
    return p;
  };
  const line = { fill: 'none', stroke: 'currentColor', 'stroke-width': String(stroke), 'stroke-linejoin': 'round', 'stroke-linecap': 'round' };
  // the lens goes first so both bubbles' strokes draw its edges
  svg.append(
    path(PATHS.lens, { fill: 'var(--accent)', class: 'mark-lens' }),
    path(PATHS.left, { ...line, class: 'mark-left' }),
    path(PATHS.right, { ...line, class: 'mark-right' }));
  return svg;
}
