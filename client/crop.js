// Picture cropping shared by the profile and guild editors: pure view maths (unit-tested in Node) and a modal cropper.
// A view is { iw, ih, fw, fh, zoom, x, y }: image size, frame size, zoom (1 = the image just covers the frame)
// and the image's top-left corner relative to the frame's, in screen pixels.

export const MAX_ZOOM = 4;

const coverScale = (v) => Math.max(v.fw / v.iw, v.fh / v.ih);
export const scaleOf = (v) => coverScale(v) * v.zoom;

/** Keeps the frame fully covered by the image. */
export function clampView(v) {
  const zoom = Math.min(MAX_ZOOM, Math.max(1, Number.isFinite(v.zoom) ? v.zoom : 1));
  const s = coverScale(v) * zoom;
  const dw = v.iw * s; const dh = v.ih * s;
  const x = Math.min(0, Math.max(v.fw - dw, Number.isFinite(v.x) ? v.x : 0));
  const y = Math.min(0, Math.max(v.fh - dh, Number.isFinite(v.y) ? v.y : 0));
  return { ...v, zoom, x, y };
}

/** The image centred in the frame at the given zoom. */
export function centredView(iw, ih, fw, fh, zoom = 1) {
  const v = { iw, ih, fw, fh, zoom: Math.min(MAX_ZOOM, Math.max(1, zoom)), x: 0, y: 0 };
  const s = scaleOf(v);
  return clampView({ ...v, x: (fw - iw * s) / 2, y: (fh - ih * s) / 2 });
}

/** Zooms to `zoom` keeping the image point under (px, py) (frame coordinates) where it is. */
export function zoomAt(v, zoom, px = v.fw / 2, py = v.fh / 2) {
  const s = scaleOf(v);
  const ix = (px - v.x) / s; const iy = (py - v.y) / s;
  const next = clampView({ ...v, zoom });
  const ns = scaleOf(next);
  return clampView({ ...next, x: px - ix * ns, y: py - iy * ns });
}

/** The same view on a frame of another size (the cropper is resized, or reopened on a narrower screen). */
export function refitView(v, fw, fh) {
  const s = scaleOf(v);
  const cx = (v.fw / 2 - v.x) / s; const cy = (v.fh / 2 - v.y) / s; // image point at the frame centre
  const next = clampView({ ...v, fw, fh });
  const ns = scaleOf(next);
  return clampView({ ...next, x: fw / 2 - cx * ns, y: fh / 2 - cy * ns });
}

/** The part of the image inside the frame, in image pixels, kept inside the image. */
export function sourceRect(v) {
  const s = scaleOf(v);
  const sw = Math.min(v.iw, v.fw / s); const sh = Math.min(v.ih, v.fh / s);
  const sx = Math.min(v.iw - sw, Math.max(0, -v.x / s)); const sy = Math.min(v.ih - sh, Math.max(0, -v.y / s));
  return { sx, sy, sw, sh };
}

/** GIF files start with "GIF87a" or "GIF89a". */
export const isGifBytes = (b) => !!b && b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61;

export const EXT = { 'image/webp': 'webp', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif' };

/* ---------- browser-only ---------- */

export async function isGifFile(file) {
  try { return isGifBytes(new Uint8Array(await file.slice(0, 6).arrayBuffer())); } catch { return false; }
}

const encode = (canvas, type, q) => new Promise((resolve) => canvas.toBlob((b) => resolve(b), type, q));

/** Draws `rect` of `source` into an out.w x out.h picture: webp, else png, else (when png is over `limit` bytes) jpeg. */
export async function renderBlob(source, rect, out, limit = Infinity) {
  const canvas = document.createElement('canvas');
  canvas.width = out.w; canvas.height = out.h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, out.w, out.h);
  const webp = await encode(canvas, 'image/webp', 0.9);
  if (webp && webp.type === 'image/webp' && webp.size <= limit) return webp;
  const png = await encode(canvas, 'image/png');
  if (png && png.size <= limit) return png;
  const jpeg = await encode(canvas, 'image/jpeg', 0.88);
  if (jpeg && jpeg.size <= limit) return jpeg;
  throw new Error('too large');
}

/**
 * Opens a modal cropper over whatever is open. Resolves { blob, view } on Apply, null on Cancel or Escape.
 * o: { h, file, title, shape: 'circle' | 'squircle' (a guild icon) | 'rect', out: { w, h }, limit, view (a previous result to start from) }
 */
export async function openCropper(o) {
  const { h } = o;
  const bmp = await createImageBitmap(o.file);
  const url = URL.createObjectURL(o.file);
  const ratio = o.out.w / o.out.h;
  const pad = 28;
  const frameSize = () => {
    const room = Math.min(window.innerWidth - 2 * pad - 48, ratio > 1 ? 520 : 300);
    const fw = Math.max(120, Math.floor(room));
    return { fw, fh: Math.round(fw / ratio) };
  };
  let { fw, fh } = frameSize();
  let view = o.view ? refitView({ ...o.view, iw: bmp.width, ih: bmp.height }, fw, fh) : centredView(bmp.width, bmp.height, fw, fh);

  const img = h('img', { class: 'crop-img', src: url, alt: '', draggable: 'false' });
  const frame = h('div', { class: 'crop-frame ' + (o.shape === 'circle' ? 'round' : o.shape === 'squircle' ? 'squircle' : '') });
  const stage = h('div', {
    class: 'crop-stage', tabindex: '0', role: 'group',
    'aria-label': 'Picture position. Drag or use the arrow keys to move it, plus and minus to zoom.',
  }, img, frame);
  const zoom = h('input', { class: 'crop-zoom', type: 'range', min: '100', max: String(MAX_ZOOM * 100), step: '1', 'aria-label': 'Zoom' });
  const stepBtn = (glyph, label, run) => h('button', { class: 'icon-btn crop-step', type: 'button', 'aria-label': label, title: label, onclick: run }, glyph);

  const paint = () => {
    const s = scaleOf(view);
    stage.style.width = fw + 2 * pad + 'px'; stage.style.height = fh + 2 * pad + 'px';
    Object.assign(frame.style, { left: pad + 'px', top: pad + 'px', width: fw + 'px', height: fh + 'px' });
    Object.assign(img.style, { left: pad + view.x + 'px', top: pad + view.y + 'px', width: view.iw * s + 'px', height: view.ih * s + 'px' });
    zoom.value = String(Math.round(view.zoom * 100));
    zoom.setAttribute('aria-valuetext', Math.round(view.zoom * 100) + ' percent');
  };
  const set = (v) => { view = clampView(v); paint(); };
  const zoomBy = (f, px, py) => { view = zoomAt(view, view.zoom * f, px, py); paint(); };
  zoom.addEventListener('input', () => { view = zoomAt(view, Number(zoom.value) / 100); paint(); });

  // Dragging with one pointer moves the picture; two pointers pinch to zoom.
  const pointers = new Map();
  let drag = null; let pinch = null;
  const local = (e) => { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left - pad, y: e.clientY - r.top - pad }; };
  stage.addEventListener('pointerdown', (e) => {
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, local(e));
    if (pointers.size === 1) drag = { start: local(e), x: view.x, y: view.y };
    else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, zoom: view.zoom, base: view };
      drag = null;
    }
    stage.classList.add('dragging');
  });
  stage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    const p = local(e);
    pointers.set(e.pointerId, p);
    if (pinch && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      view = zoomAt(pinch.base, pinch.zoom * (Math.hypot(a.x - b.x, a.y - b.y) / pinch.d), (a.x + b.x) / 2, (a.y + b.y) / 2);
      paint();
    } else if (drag) set({ ...view, x: drag.x + p.x - drag.start.x, y: drag.y + p.y - drag.start.y });
  });
  const lift = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 1) { const p = [...pointers.values()][0]; drag = { start: p, x: view.x, y: view.y }; }
    if (pointers.size === 0) { drag = null; stage.classList.remove('dragging'); }
  };
  stage.addEventListener('pointerup', lift);
  stage.addEventListener('pointercancel', lift);
  stage.addEventListener('wheel', (e) => { e.preventDefault(); const p = local(e); zoomBy(Math.exp(-e.deltaY * 0.0015), p.x, p.y); }, { passive: false });
  stage.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 40 : 8;
    const moves = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    if (moves[e.key]) { e.preventDefault(); set({ ...view, x: view.x + moves[e.key][0], y: view.y + moves[e.key][1] }); } else if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomBy(1.1); } else if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomBy(1 / 1.1); } else if (e.key === '0') { e.preventDefault(); set(centredView(view.iw, view.ih, fw, fh)); }
  });

  const onResize = () => { const n = frameSize(); if (n.fw !== fw) { fw = n.fw; fh = n.fh; view = refitView(view, fw, fh); paint(); } };
  window.addEventListener('resize', onResize);

  const err = h('p', { class: 'form-error', role: 'alert' });
  const apply = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Apply');
  const cancel = h('button', { class: 'btn', type: 'button' }, 'Cancel');
  const titleId = 'crop-title-' + Math.random().toString(36).slice(2, 8);
  const form = h('form', { method: 'dialog', class: 'crop-form' },
    h('h2', { id: titleId }, o.title),
    h('p', { class: 'crop-hint' }, 'Drag to move the picture. Scroll, pinch or use the slider to zoom.'),
    h('div', { class: 'crop-wrap' }, stage),
    h('div', { class: 'crop-tools' },
      stepBtn('−', 'Zoom out', () => zoomBy(1 / 1.2)), zoom, stepBtn('+', 'Zoom in', () => zoomBy(1.2)),
      h('button', { class: 'btn crop-reset', type: 'button', onclick: () => set(centredView(view.iw, view.ih, fw, fh)) }, 'Reset')),
    err,
    h('div', { class: 'dlg-actions' }, cancel, apply));
  const dlg = h('dialog', { class: 'dlg crop-dlg', 'aria-labelledby': titleId }, form);

  return new Promise((resolve) => {
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      window.removeEventListener('resize', onResize);
      URL.revokeObjectURL(url);
      bmp.close?.();
      if (dlg.open) dlg.close();
      dlg.remove();
      resolve(result);
    };
    cancel.addEventListener('click', () => finish(null));
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); e.stopPropagation(); finish(null); });
    dlg.addEventListener('keydown', (e) => { if (e.key === 'Escape') e.stopPropagation(); }); // never let Escape reach the editor underneath
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      apply.disabled = true; err.textContent = '';
      try {
        const blob = await renderBlob(bmp, sourceRect(view), o.out, o.limit);
        finish({ blob, view });
      } catch {
        err.textContent = 'That picture is too large even after compressing. Zoom in or pick a smaller one.';
        apply.disabled = false;
      }
    });
    document.body.append(dlg);
    paint();
    dlg.showModal();
    stage.focus();
  });
}
