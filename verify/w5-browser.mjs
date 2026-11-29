// Helper for the browser checks: the real app on a temp database, driven by installed Chrome.
// Playwright is not a dependency: it is loaded from PLAYWRIGHT_DIR (or this folder) at check time only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/index.js';
import { assert, listen, client } from './lib.mjs';

export { assert };

const pwDir = process.env.PLAYWRIGHT_DIR || path.resolve(fileURLToPath(new URL('..', import.meta.url))); // a folder with playwright installed
const { chromium } = createRequire(path.join(pwDir, 'package.json'))('playwright');

export const PHONE = { width: 390, height: 844 };
export const DESKTOP = { width: 1280, height: 800 };

export async function start({ browserArgs = [], ...options } = {}) { // options go to createApp (e.g. config), after the temp files; browserArgs to Chrome
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-w5-'));
  const app = createApp({ dbFile: path.join(dir, 'w5.db'), dataDir: path.join(dir, 'data'), ...options });
  const base = await listen(app.server);
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-swiftshader', ...browserArgs] });
  const errors = [];
  return {
    base, call: client(base), errors,
    // A page that records uncaught errors and console errors; `token` signs it in before any script runs.
    // `touch` emulates a phone (touch, no hover, mobile viewport); `before(page)` runs before the first load (routes, init scripts).
    async page(viewport, { token, touch = false, before, colorScheme } = {}) {
      const ctx = await browser.newContext({ viewport, ...(touch && { hasTouch: true, isMobile: true, deviceScaleFactor: 2 }), ...(colorScheme && { colorScheme }) });
      if (token) await ctx.addInitScript((t) => localStorage.setItem('parley.token', t), token);
      const p = await ctx.newPage();
      p.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
      // failed requests are recorded with their path; Chrome's matching "Failed to load resource" console line adds nothing
      p.on('response', (r) => { if (r.status() >= 400) errors.push(`http ${r.status()} ${new URL(r.url()).pathname}`); });
      p.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push('console: ' + m.text()); });
      if (before) await before(p);
      await p.goto(base + '/');
      return p;
    },
    async close() {
      await browser.close();
      app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const box = (p, sel) => p.locator(sel).first().evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }; });
export const noHScroll = (p) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
// transitions are .28s; wait them out before measuring geometry
export const settle = (p) => p.waitForTimeout(450);
