// The mark's geometry must hold together, and every place that draws the mark must draw the same paths.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { GEOMETRY, PATHS } from '../../client/brand.js';

const nums = (d) => d.match(/-?\d+(\.\d+)?/g).map(Number);
const dist = ([x1, y1], [x2, y2]) => Math.hypot(x1 - x2, y1 - y2);
const near = (a, b, eps = 0.02) => Math.abs(a - b) <= eps;

test('the lens corners lie on both bubbles', () => {
  const n = nums(PATHS.lens);
  const top = [n[0], n[1]];
  const bottom = [n[7], n[8]];
  for (const p of [top, bottom]) {
    assert.ok(near(dist(p, GEOMETRY.left), GEOMETRY.r), `lens corner ${p} is off the left bubble`);
    assert.ok(near(dist(p, GEOMETRY.right), GEOMETRY.r), `lens corner ${p} is off the right bubble`);
  }
  assert.ok(top[1] < bottom[1], 'the lens runs top to bottom');
});

test('each bubble starts and ends its arc on its own circle and its tail points outward', () => {
  for (const side of ['left', 'right']) {
    const n = nums(PATHS[side]);
    const start = [n[0], n[1]]; const end = [n[7], n[8]]; const tip = [n[9], n[10]];
    const c = GEOMETRY[side];
    assert.ok(near(dist(start, c), GEOMETRY.r), `${side} arc start is off its circle`);
    assert.ok(near(dist(end, c), GEOMETRY.r), `${side} arc end is off its circle`);
    assert.ok(dist(tip, c) > GEOMETRY.r + 3, `${side} tail does not leave the bubble`);
    const outward = side === 'left' ? tip[0] < c[0] : tip[0] > c[0];
    assert.ok(outward, `${side} tail points toward the other bubble`);
  }
});

test('the bubbles overlap but neither swallows the other', () => {
  const d = dist(GEOMETRY.left, GEOMETRY.right);
  assert.ok(d > 0 && d < 2 * GEOMETRY.r, 'circles must intersect');
  assert.ok(d > GEOMETRY.r * 0.5, 'the lens should stay a lens, not most of a circle');
});

test('the favicon draws exactly the same three paths', () => {
  const svg = fs.readFileSync(new URL('../../client/favicon.svg', import.meta.url), 'utf8');
  const ds = [...svg.matchAll(/\sd="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ds.sort(), Object.values(PATHS).sort());
});

test('the in-app mark uses theme tokens, never fixed colours', () => {
  const src = fs.readFileSync(new URL('../../client/brand.js', import.meta.url), 'utf8');
  assert.ok(!/#[0-9a-f]{3,8}\b/i.test(src), 'brand.js must not hard-code colours');
  assert.match(src, /var\(--accent\)/);
  assert.match(src, /currentColor/);
});

test('app.js takes the mark from brand.js instead of drawing its own', () => {
  const app = fs.readFileSync(new URL('../../client/app.js', import.meta.url), 'utf8');
  assert.match(app, /from '\.\/brand\.js'/);
  assert.ok(!/function brandMark\(/.test(app), 'app.js still defines its own brandMark');
});
