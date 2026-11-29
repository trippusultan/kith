import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clampView, centredView, zoomAt, refitView, sourceRect, scaleOf, isGifBytes, MAX_ZOOM } from '../../client/crop.js';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const covers = (v) => {
  const s = scaleOf(v);
  assert.ok(v.x <= 1e-9 && v.y <= 1e-9, 'no gap at the top or left');
  assert.ok(v.x + v.iw * s >= v.fw - 1e-9 && v.y + v.ih * s >= v.fh - 1e-9, 'no gap at the bottom or right');
};

test('centredView covers the frame and centres the picture', () => {
  const v = centredView(1000, 500, 200, 200); // wide picture in a square frame
  close(scaleOf(v), 0.4); close(v.x, -100); close(v.y, 0); covers(v);
  assert.deepEqual(sourceRect(v), { sx: 250, sy: 0, sw: 500, sh: 500 }); // same as the old centre crop
  const b = centredView(900, 900, 300, 100); // square picture, 3:1 banner
  assert.deepEqual(sourceRect(b), { sx: 0, sy: 300, sw: 900, sh: 300 });
});

test('clampView keeps the frame covered and the zoom in range', () => {
  const v = centredView(1000, 500, 200, 200);
  covers(clampView({ ...v, x: 50, y: 30 }));
  covers(clampView({ ...v, x: -5000, y: -5000 }));
  assert.equal(clampView({ ...v, zoom: 0.2 }).zoom, 1);
  assert.equal(clampView({ ...v, zoom: 99 }).zoom, MAX_ZOOM);
  assert.equal(clampView({ ...v, zoom: NaN }).zoom, 1);
  const r = clampView({ ...v, x: NaN, y: NaN }); assert.ok(Number.isFinite(r.x) && Number.isFinite(r.y));
});

test('zoomAt keeps the point under the pointer still', () => {
  const v = centredView(800, 800, 200, 200);
  const px = 150; const py = 60;
  const s = scaleOf(v); const ix = (px - v.x) / s; const iy = (py - v.y) / s;
  const z = zoomAt(v, 2, px, py);
  const zs = scaleOf(z);
  close(z.zoom, 2); close(z.x + ix * zs, px); close(z.y + iy * zs, py); covers(z);
  // zooming back out to 1 can only land on a covering view
  covers(zoomAt(z, 1, 0, 0));
});

test('sourceRect follows panning and zoom, inside the image', () => {
  let v = centredView(1000, 1000, 100, 100); // scale 0.1
  v = zoomAt(v, 4, 0, 0); // top-left corner fixed, scale 0.4
  const r = sourceRect(v);
  close(r.sw, 250); close(r.sh, 250);
  assert.ok(r.sx >= 0 && r.sy >= 0 && r.sx + r.sw <= 1000 + 1e-9 && r.sy + r.sh <= 1000 + 1e-9);
  const moved = sourceRect(clampView({ ...v, x: v.x - 40 }));
  close(moved.sx, r.sx + 100); // 40 screen px at scale 0.4 = 100 image px
});

test('refitView keeps the framed centre when the frame changes size', () => {
  let v = zoomAt(centredView(1200, 600, 300, 100), 2.5, 40, 20);
  const before = sourceRect(v);
  const cx = before.sx + before.sw / 2; const cy = before.sy + before.sh / 2;
  v = refitView(v, 150, 50);
  const after = sourceRect(v);
  close(after.sx + after.sw / 2, cx, 1e-6); close(after.sy + after.sh / 2, cy, 1e-6);
  close(after.sw, before.sw); covers(v);
});

test('isGifBytes recognises both GIF signatures only', () => {
  const enc = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  assert.equal(isGifBytes(enc('GIF89a')), true);
  assert.equal(isGifBytes(enc('GIF87a....')), true);
  assert.equal(isGifBytes(enc('GIF88a')), false);
  assert.equal(isGifBytes(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), false);
  assert.equal(isGifBytes(enc('GIF8')), false);
  assert.equal(isGifBytes(null), false);
});
