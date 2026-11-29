// Shared helpers for the verify scripts. Not part of the app.
import assert from 'node:assert/strict';

export { assert };

export async function listen(server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${server.address().port}`;
}

export function client(base) {
  return async function call(method, path, { token, body, raw } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + path, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const text = await res.text();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, body: json };
  };
}

// Collects bus dispatches so tests can assert on them.
export function tap(bus) {
  const seen = [];
  bus.on('dispatch', (p) => seen.push(p));
  return { seen, take(t) { const i = seen.findIndex((p) => p.t === t); return i < 0 ? null : seen.splice(i, 1)[0]; }, clear() { seen.length = 0; } };
}

// Minimal SSE reader over fetch. frames: [{ id, data }]; next(pred, ms) waits for a matching frame.
export async function sse(url, { headers } = {}) {
  const ctrl = new AbortController();
  const res = await fetch(url, { headers, signal: ctrl.signal });
  const frames = []; const waiters = [];
  let comments = 0;
  const pump = (async () => {
    if (!res.body) return;
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let k;
        while ((k = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, k); buf = buf.slice(k + 2);
          const f = { id: null, data: '' }; let isComment = true;
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) continue;
            isComment = false;
            if (line.startsWith('id:')) f.id = line.slice(3).trim();
            else if (line.startsWith('data:')) f.data += line.slice(5).trimStart();
          }
          if (isComment) { comments++; continue; }
          f.json = JSON.parse(f.data); frames.push(f);
          for (const w of [...waiters]) if (w.pred(f.json)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(f.json); }
        }
      }
    } catch { /* aborted */ }
  })();
  return {
    status: res.status, headers: res.headers, frames, get comments() { return comments; },
    next(pred, ms = 3000) {
      const hit = frames.find((f) => pred(f.json) && !f.used);
      if (hit) { hit.used = true; return Promise.resolve(hit.json); }
      return new Promise((resolve, reject) => {
        const w = { pred, resolve: (v) => { clearTimeout(t); const f = frames.find((x) => x.json === v); if (f) f.used = true; resolve(v); } };
        const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error('timed out waiting for frame')); }, ms);
        waiters.push(w);
      });
    },
    async none(pred, ms = 400) { await new Promise((r) => setTimeout(r, ms)); assert.ok(!frames.some((f) => !f.used && pred(f.json)), 'unexpected frame delivered'); },
    close() { ctrl.abort(); return pump; },
  };
}

export const isDispatch = (t) => (f) => f.op === 0 && f.t === t;
export const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
