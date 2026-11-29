// Browser checks: waiting drawn in the mark's language, one surface per run:
// node verify/w10-loading.mjs <boot|motion|sync|sections|copy|themes|phone>
// Waits are made visible by holding a request in the browser (Playwright routes) and releasing it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { start, assert, box, noHScroll, settle, PHONE, DESKTOP } from './w5-browser.mjs';

const surface = process.argv[2];
const SURFACES = ['boot', 'motion', 'sync', 'sections', 'copy', 'themes', 'phone'];
assert.ok(SURFACES.includes(surface), 'usage: node verify/w10-loading.mjs <' + SURFACES.join('|') + '>');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// the message limit raised (5 per 5 s per person otherwise), so a channel long enough to page can be seeded
const env = await start({ config: { ratelimit: { limits: { messages: [500, 1] } } } });
const { call } = env;
const reg = async (username) => (await call('POST', '/api/auth/register', { body: { username, password: 'w10password1' } })).body;
const auth = (u) => ({ token: u.token });
const css = (p, sel, prop) => p.locator(sel).first().evaluate((el, prop) => getComputedStyle(el).getPropertyValue(prop).trim(), prop);

// a request held until release(): route the pattern, park every match on a promise
async function hold(p, pattern) {
  let release;
  const gate = new Promise((r) => { release = r; });
  let seen = 0;
  const handler = async (route) => { seen++; await gate; await route.continue().catch(() => {}); };
  await p.route(pattern, handler);
  return { release: async () => { release(); await p.unroute(pattern, handler); }, seen: () => seen };
}
// every running animation in `scope`, frozen at local time t (delays included), so a frame can be read exactly
const seek = (p, t, scope = 'body') => p.evaluate(([t, scope]) => {
  for (const a of document.querySelector(scope).getAnimations({ subtree: true })) { a.pause(); a.currentTime = t; }
}, [t, scope]);
const tx = (p, sel) => p.locator(sel).first().evaluate((el) => new DOMMatrix(getComputedStyle(el).transform === 'none' ? undefined : getComputedStyle(el).transform).e);
const running = (p, scope) => p.evaluate((scope) => document.querySelector(scope)?.getAnimations({ subtree: true }).length ?? -1, scope);

// colours: rgb()/rgba() or color(srgb …) with alpha, composited over an opaque ground
const parse = (c) => {
  let m = c.match(/^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.]+))?\)/);
  if (m) return [m[1] * 255, m[2] * 255, m[3] * 255, m[4] === undefined ? 1 : Number(m[4])];
  m = c.match(/rgba?\(([\d.]+),? ([\d.]+),? ([\d.]+)(?:,? \/? ?([\d.]+))?\)/);
  assert.ok(m, 'a colour this check can read: ' + c);
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
};
const over = (top, ground) => { const [r, g, b, a] = parse(top); const [R, G, B] = parse(ground); return [r * a + R * (1 - a), g * a + G * (1 - a), b * a + B * (1 - a)]; };
const lum = ([r, g, b]) => [r, g, b].map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }).reduce((s, x, i) => s + x * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

// a space with a channel and `messages` messages, owned by `u`
async function world(u, { messages = 3 } = {}) {
  const t = auth(u);
  const g = (await call('POST', '/api/guilds', { ...t, body: { name: 'Riverside Choir' } })).body;
  const ch = (await call('GET', `/api/guilds/${g.id}/channels`, t)).body.find((c) => c.type === 'text');
  for (let i = 0; i < messages; i++) {
    const r = await call('POST', `/api/channels/${ch.id}/messages`, { ...t, body: { content: `line ${i + 1} of the rehearsal notes` } });
    assert.ok(r.status < 300, 'seeded message ' + (i + 1) + ': ' + r.status);
  }
  return { g, ch };
}
const openAt = async (u, viewport = DESKTOP, sel) => {
  const p = await env.page(viewport, auth(u));
  if (sel) { await p.evaluate((s) => localStorage.setItem('parley.selection', JSON.stringify(s)), sel); await p.reload(); }
  await p.waitForSelector('.app .main-head');
  return p;
};

try {
  if (surface === 'boot') {
    const p = await env.page(DESKTOP);
    const app = await hold(p, '**/app.js');
    await p.reload({ waitUntil: 'commit' });
    await p.waitForSelector('#root .boot .draft');
    assert.equal(await p.locator('#root .draft .draft-bubble').count(), 2, 'two voices');
    assert.equal(await p.locator('#root .draft .draft-lens').count(), 1, 'one lens');
    assert.equal(await p.locator('#root .draft .draft-tick').count(), 2, 'a tick at each crossing');
    assert.equal(await p.locator('#root .draft .draft-rule').count(), 1, 'the construction rule');
    assert.equal(await p.locator('#root .draft').getAttribute('aria-hidden'), 'true', 'the drawing is decoration');
    const cap = p.locator('#root .boot-caption');
    assert.equal((await cap.textContent()).trim(), 'opening kith');
    assert.equal(await cap.getAttribute('role'), 'status', 'the caption is the status');
    assert.match(await css(p, '#root .boot-caption', 'font-family'), /mono|Consolas|Menlo/i, 'mono caption');
    const b = await box(p, '#root .draft');
    assert.ok(Math.abs(b.x + b.w / 2 - DESKTOP.width / 2) < 4 && Math.abs(b.y + b.h / 2 - DESKTOP.height / 2) < 60, 'centred on the page: ' + JSON.stringify(b));
    assert.ok(b.w >= 200, 'drawn at a readable size');
    assert.equal(app.seen(), 1, 'app.js was asked for and is still held: no module has run');
    await app.release();
    await p.reload();
    await p.waitForSelector('.auth');
    assert.equal(await p.locator('#root .boot').count(), 0, 'the app replaced the boot figure');
    // the chosen theme is on the page before any module runs
    const q = await env.page(DESKTOP);
    await q.evaluate(() => localStorage.setItem('parley.appearance', JSON.stringify({ theme: 'light' })));
    const held = await hold(q, '**/app.js');
    await q.reload({ waitUntil: 'commit' });
    await q.waitForSelector('#root .boot');
    assert.equal(await q.evaluate(() => document.documentElement.dataset.theme), 'light', 'theme set in <head>');
    assert.equal(await css(q, '#root .boot', 'background-color'), 'rgb(250, 249, 246)', 'the boot paper is Daylight before the app runs');
    await held.release();
    assert.deepEqual(env.errors.filter((e) => !/app\.js/.test(e)), [], 'no page errors');
    console.log('w10 boot passed');
  }

  else if (surface === 'motion') {
    const p = await env.page(DESKTOP);
    const app = await hold(p, '**/app.js');
    await p.reload({ waitUntil: 'commit' });
    await p.waitForSelector('#root .boot .draft');
    const L = '#root .draft-left';
    const dash = (sel) => p.locator(sel).first().evaluate((el) => parseFloat(getComputedStyle(el).strokeDashoffset));
    const op = (sel) => p.locator(sel).first().evaluate((el) => parseFloat(getComputedStyle(el).opacity));
    const clip = () => css(p, '#root .draft-lens', 'clip-path');
    await seek(p, 0, '#root');
    assert.ok(await tx(p, L) < -30, 'the voices start apart');
    assert.ok(await tx(p, '#root .draft-right') > 30);
    assert.ok(await dash(`${L} .draft-bubble`) > 0.95, 'not drawn yet');
    assert.equal(await op('#root .draft-tick'), 0, 'no ticks before they meet');
    assert.match(await clip(), /-18%/, 'no highlighter yet');
    await seek(p, 1120, '#root');
    assert.ok(Math.abs(await tx(p, L)) < 0.6, 'met, one radius apart, when the ticks begin: ' + await tx(p, L));
    assert.ok(await dash(`${L} .draft-bubble`) < 0.03, 'drawn by then');
    assert.match(await clip(), /-18%/, 'still no highlighter while the ticks land');
    await seek(p, 1500, '#root');
    assert.ok(await op('#root .draft-tick') > 0.95, 'ticks in');
    const mid = await clip();
    assert.ok(!/-18%/.test(mid) && !/124%/.test(mid), 'the highlighter is mid-stroke: ' + mid);
    await seek(p, 2200, '#root');
    assert.match(await clip(), /124%/, 'the lens is filled');
    assert.notEqual(await p.locator('#root .draft-lens').evaluate((el) => getComputedStyle(el).fill), 'none', 'and painted');
    // the rest: breathing, never drawing again
    await seek(p, 2300 + 3200, '#root');
    const lean = await tx(p, L);
    assert.ok(lean < -1.5 && lean > -3, 'the voices lean back a hair: ' + lean);
    assert.ok(await op('#root .draft-lens') < 0.75, 'the common ground dims with them');
    assert.ok(await dash(`${L} .draft-bubble`) < 0.001 && await dash('#root .draft-rule') < 0.001, 'nothing redraws');
    await seek(p, 2300 + 6400 * 3, '#root');
    assert.ok(Math.abs(await tx(p, L)) < 0.3 && await op('#root .draft-lens') > 0.97, 'and come back');
    // reduced motion: the finished mark at once, nothing running
    const q = await env.page(DESKTOP);
    await q.emulateMedia({ reducedMotion: 'reduce' });
    const held = await hold(q, '**/app.js');
    await q.reload({ waitUntil: 'commit' });
    await q.waitForSelector('#root .boot .draft');
    assert.equal(await running(q, '#root'), 0, 'no animation under reduced motion');
    assert.equal(await q.locator('#root .draft-left').evaluate((el) => getComputedStyle(el).transform), 'none', 'voices in place');
    assert.equal(await q.locator('#root .draft-lens').evaluate((el) => getComputedStyle(el).clipPath), 'none', 'lens lit');
    assert.equal(await q.locator('#root .draft-tick').first().evaluate((el) => getComputedStyle(el).opacity), '1', 'ticks shown');
    assert.equal(await q.locator('#root .draft-left .draft-bubble').evaluate((el) => parseFloat(getComputedStyle(el).strokeDashoffset)), 0, 'drawn');
    await held.release(); await app.release();
    console.log('w10 motion passed');
  }

  else if (surface === 'sync') {
    const me = await reg('w10_sync');
    const { g, ch } = await world(me);
    const p = await env.page(DESKTOP, auth(me));
    await p.evaluate((s) => localStorage.setItem('parley.selection', JSON.stringify(s)), { guildId: g.id, channelId: ch.id });
    // connecting: the account fetch held
    const who = await hold(p, '**/api/users/@me');
    const gw = await hold(p, '**/gateway?**');
    await p.reload({ waitUntil: 'commit' });
    await p.waitForFunction(() => document.querySelector('#root .boot-caption')?.textContent === 'connecting');
    assert.equal(await p.locator('#root .boot .draft').count(), 1, 'the mark while connecting');
    await who.release();
    // the first sync: the stream held, so no READY yet
    await p.waitForSelector('.app .main-head');
    await p.waitForSelector('.channel-list .ruled-channels, .ruled-channels');
    assert.equal(await p.locator('.ruled-channels .ruled-line').count(), 5, 'ruled channel rows');
    assert.equal(await p.locator('.members .ruled-members').count(), 1, 'ruled member rows, the space is coming back');
    assert.ok(await p.locator('.members').isVisible(), 'the member column shows');
    const cap = p.locator('.app .boot.in-app .boot-caption');
    assert.equal((await cap.textContent()).trim(), 'gathering your spaces and conversations');
    assert.equal(await cap.getAttribute('role'), 'status');
    assert.ok(!(await p.locator('.app .banner, .app [class*=banner]').first().isVisible().catch(() => false)), 'no "Connecting…" bar over the drawn mark');
    assert.equal(await p.locator('.app .boot.in-app .draft').count(), 1, 'the mark in the reading area');
    assert.equal(await p.locator('.app [role=status]:not(.sr)').filter({ hasText: /\S/ }).count() >= 1, true);
    assert.equal(await p.locator('.ruled [role=status]').count(), 0, 'one status speaks for the sync, not three');
    assert.equal(await p.locator('.ghost-channels, .ghost').count(), 0, 'no "not made yet" ghosts while things are on their way');
    assert.ok(!/No space yet/.test(await p.locator('.guild-name').textContent()), 'no "No space yet" while syncing');
    assert.ok(gw.seen() >= 1, 'the stream was asked for');
    await gw.release();
    await p.waitForSelector(`.chan-item[data-channel-id="${ch.id}"]`);
    await p.waitForSelector('.msg');
    assert.equal(await p.locator('.ruled').count(), 0, 'every skeleton gone after READY');
    assert.equal(await p.locator('.app .draft').count(), 0, 'and the figure');
    assert.equal(await p.locator('.members .member, .members [data-user-id]').count() > 0, true, 'the real member list');
    // with no space to come back to, no member column appears for the sync
    const q = await env.page(DESKTOP, auth(me));
    await q.evaluate(() => localStorage.setItem('parley.selection', JSON.stringify({ guildId: '@me', channelId: null })));
    const gw2 = await hold(q, '**/gateway?**');
    await q.reload();
    await q.waitForSelector('.ruled-channels');
    assert.ok(!(await q.locator('.members').isVisible()), 'no member column for the DM page');
    await gw2.release();
    // a failed connection: drawn, apart, still, with a way to try again
    const r = await env.page(DESKTOP, auth(me));
    let fail = true;
    await r.route('**/api/users/@me', (route) => (fail ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"message":"The server is not answering."}' }) : route.continue()));
    await r.reload();
    await r.waitForSelector('#root .boot.is-stopped');
    assert.ok(await r.locator('#root .boot-caption.is-error').isVisible(), 'the reason, in the danger colour');
    assert.equal(await running(r, '#root .boot'), 0, 'nothing moves after a failure');
    assert.equal(await r.locator('#root .draft-lens').evaluate((el) => getComputedStyle(el).opacity), '0', 'no common ground lit');
    assert.ok(await tx(r, '#root .draft-left') < -10, 'the voices held apart');
    fail = false;
    await r.locator('#root .boot .btn', { hasText: 'Try again' }).click();
    await r.waitForSelector('.app .main-head');
    env.errors.length = 0; // the 503 above was deliberate
    console.log('w10 sync passed');
  }

  else if (surface === 'sections') {
    const me = await reg('w10_sections');
    const { g, ch } = await world(me, { messages: 64 });
    const t = auth(me);
    const first = (await call('GET', `/api/channels/${ch.id}/messages?limit=1`, t)).body[0];
    await call('PUT', `/api/channels/${ch.id}/pins/${first.id}`, t);
    await call('PUT', `/api/guilds/${g.id}/bans/${(await reg('w10_banned')).user?.id || 'x'}`, { ...t, body: { reason: 'spam' } }).catch(() => {});
    // messages: the page held while the channel opens
    const p = await env.page(DESKTOP, t);
    await p.evaluate((s) => localStorage.setItem('parley.selection', JSON.stringify(s)), { guildId: g.id, channelId: ch.id });
    const msgs = await hold(p, (u) => /\/api\/channels\/[^/]+\/messages\?(?!.*before)/.test(u.href));
    await p.reload();
    await p.waitForSelector('.messages .ruled-messages');
    assert.equal(await p.locator('.ruled-messages .ruled-face').count(), 4, 'ruled message groups, each with a face');
    assert.equal((await p.locator('.ruled-messages .sr[role=status]').textContent()).trim(), 'Loading messages');
    assert.equal(await p.getByText('Loading messages…').count(), 0, 'no bare loading line');
    await msgs.release();
    await p.waitForSelector('.msg');
    assert.equal(await p.locator('.ruled-messages').count(), 0, 'the messages replace it');
    // older messages: the miniature at the top
    const older = await hold(p, (u) => /\/messages\?.*before=/.test(u.href));
    await p.locator('.messages').first().evaluate((el) => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
    await p.waitForSelector('.wait .wait-mark');
    assert.equal((await p.locator('.wait').first().textContent()).trim(), 'loading older messages');
    assert.equal(await p.locator('.wait').first().getAttribute('role'), 'status');
    await older.release();
    await p.waitForFunction(() => !document.querySelector('.messages .wait'));
    // settings sections: bans, invites, audit log
    for (const [tab, pattern, done] of [['bans', '**/bans', '.bans-row, .st-ghost'], ['invites', '**/invites', '.inv-row, .st-ghost'], ['audit', '**/audit-log**', '.audit-row, .st-ghost']]) {
      const held = await hold(p, pattern);
      await p.click('.guild-name'); await p.waitForSelector('.menu');
      await p.locator('.menu .menu-item', { hasText: /^Space settings$/ }).click();
      await p.waitForSelector('dialog.st-sheet[open]');
      await p.locator(`dialog.st-sheet[open] .st-tab[data-section="${tab}"]`).click();
      await p.waitForSelector('dialog.st-sheet[open] .st-body .ruled-rows');
      assert.equal(await p.locator('dialog.st-sheet[open] .st-body .ruled-rows .sr[role=status]').count(), 1, tab + ': a status');
      assert.equal(await p.locator('dialog.st-sheet[open] .st-loading').filter({ hasText: /loading/i }).count(), 0, tab + ': no bare loading line');
      await held.release();
      await p.waitForSelector(`dialog.st-sheet[open] :is(${done})`);
      assert.equal(await p.locator('dialog.st-sheet[open] .ruled').count(), 0, tab + ': replaced when it lands');
      await p.keyboard.press('Escape'); await p.waitForSelector('dialog.st-sheet', { state: 'detached' }); await settle(p);
    }
    // pins panel: the miniature
    const pins = await hold(p, '**/pins');
    await p.click('[data-action="pins"]');
    await p.waitForSelector('.wait', { timeout: 5000 });
    assert.equal((await p.locator('.wait').first().textContent()).trim(), 'loading pinned messages');
    await pins.release();
    await p.waitForFunction(() => !document.querySelector('.wait'));
    await p.keyboard.press('Escape'); await settle(p);
    // the sessions list in account settings
    const sess = await hold(p, '**/api/users/@me/sessions');
    await p.click('.me button[aria-label="Account menu"]');
    await p.locator('.menu .menu-item', { hasText: /^Account settings$/ }).click();
    await p.waitForSelector('dialog.dlg[open] .acct-wait .wait');
    assert.equal((await p.locator('dialog.dlg[open] .acct-wait .wait').textContent()).trim(), 'loading sessions');
    await sess.release();
    await p.waitForSelector('dialog.dlg[open] .acct-session');
    assert.equal(await p.locator('dialog.dlg[open] .acct-wait').count(), 0, 'sessions replace it');
    await p.keyboard.press('Escape'); await settle(p);
    // forum posts
    const forum = (await call('POST', `/api/guilds/${g.id}/channels`, { ...t, body: { name: 'questions', type: 'forum' } })).body;
    await p.waitForSelector(`.chan-item[data-channel-id="${forum.id}"]`);
    const posts = await hold(p, '**/posts?**');
    await p.click(`.chan-item[data-channel-id="${forum.id}"]`);
    await p.waitForSelector('.ruled-rows .sr[role=status]');
    assert.equal((await p.locator('.ruled-rows .sr[role=status]').textContent()).trim(), 'Loading posts');
    await posts.release();
    await p.waitForFunction(() => !document.querySelector('.ruled'));
    assert.deepEqual(env.errors, [], 'no page errors');
    console.log('w10 sections passed');
  }

  else if (surface === 'copy') {
    const p = await env.page(DESKTOP);
    await p.waitForSelector('.auth');
    const foot = (await p.locator('.auth-foot').textContent()).trim();
    assert.match(foot, /hosted/i, 'the sign-in page says Kith is hosted: ' + foot);
    assert.doesNotMatch(foot, /own server/i);
    const toggle = p.locator('.auth button', { hasText: /create (an )?account|register|sign up/i }).first();
    if (await toggle.count()) { await toggle.click(); await settle(p); assert.match(await p.locator('.auth-foot').textContent(), /hosted/i, 'and the register page'); }
    // a positive control first: the scan finds a phrase it should
    const scan = (re) => {
      const hits = [];
      const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name);
        if (e.isDirectory()) walk(f); else if (/\.(js|html|css)$/.test(e.name) && re.test(fs.readFileSync(f, 'utf8'))) hits.push(path.relative(ROOT, f));
      } };
      walk(path.join(ROOT, 'client'));
      return hits;
    };
    assert.ok(scan(/hosted for you/i).length >= 1, 'control: the scan sees client files');
    assert.deepEqual(scan(/own server|self-host|run your own/i), [], 'no client file says it runs on your own server');
    console.log('w10 copy passed');
  }

  else if (surface === 'themes') {
    // the loading rules name no colour literals
    const sheet = fs.readFileSync(path.join(ROOT, 'client', 'style.css'), 'utf8');
    const block = sheet.slice(sheet.indexOf('/* ---------- waiting (client/loading.js'));
    assert.ok(block.length > 2000, 'found the loading block');
    assert.deepEqual(block.match(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|[:\s](?:black|white)\b(?!-)/gi) || [], [], 'tokens only');
    assert.equal('i { color: white }'.match(/[:\s](?:black|white)\b(?!-)/gi)?.length, 1, 'control: the scan sees a colour word');
    for (const theme of ['lamplight', 'dusk', 'light']) {
      const me = await reg('w10_th_' + theme);
      const { g, ch } = await world(me);
      const p = await env.page(DESKTOP, auth(me));
      await p.evaluate(([s, th]) => { localStorage.setItem('parley.selection', JSON.stringify(s)); localStorage.setItem('parley.appearance', JSON.stringify({ theme: th })); }, [{ guildId: g.id, channelId: ch.id }, theme]);
      const gw = await hold(p, '**/gateway?**');
      await p.reload();
      await p.waitForSelector('.app .boot.in-app .draft');
      await p.evaluate(() => { for (const a of document.getAnimations()) { a.pause(); a.currentTime = 2200; } });
      const ground = await css(p, '.main', 'background-color');
      const ink = await p.locator('.app .draft-bubble').first().evaluate((el) => getComputedStyle(el).stroke);
      const cap = await css(p, '.app .boot-caption', 'color');
      const lens = await p.locator('.app .draft-lens').evaluate((el) => getComputedStyle(el).fill);
      const accent = await p.evaluate(() => { const d = document.createElement('i'); d.style.color = 'var(--accent)'; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; });
      assert.equal(lens, accent, theme + ': the lens is the accent');
      assert.ok(contrast(over(ink, ground), parse(ground).slice(0, 3)) >= 4.5, theme + ': the voices read');
      assert.ok(contrast(over(cap, ground), parse(ground).slice(0, 3)) >= 3, theme + ': the caption reads');
      const side = await css(p, '.side', 'background-color');
      const line = await p.locator('.ruled-channels .ruled-line').first().evaluate((el) => getComputedStyle(el).backgroundColor);
      const c1 = contrast(over(line, side), parse(side).slice(0, 3));
      assert.ok(c1 >= 1.6, `${theme}: ruled rows are visible (${c1.toFixed(2)})`);
      await gw.release();
    }
    // reduced motion: rows neither ink nor sweep
    const me = await reg('w10_th_still');
    await world(me);
    const p = await env.page(DESKTOP, auth(me));
    await p.emulateMedia({ reducedMotion: 'reduce' });
    const gw = await hold(p, '**/gateway?**');
    await p.reload();
    await p.waitForSelector('.ruled-channels');
    assert.equal(await running(p, '.app'), 0, 'nothing runs under reduced motion');
    assert.equal(await p.locator('.ruled-line').first().evaluate((el) => getComputedStyle(el).transform), 'none', 'rows fully inked');
    assert.equal(await p.locator('.ruled-sheet').first().evaluate((el) => getComputedStyle(el, '::after').animationName), 'none', 'no sweep');
    await gw.release();
    console.log('w10 themes passed');
  }

  else if (surface === 'phone') {
    const p = await env.page(PHONE);
    const held = await hold(p, '**/app.js');
    await p.reload({ waitUntil: 'commit' });
    await p.waitForSelector('#root .boot .draft');
    assert.ok((await box(p, '#root .draft')).w >= 160, 'the figure stays readable');
    assert.ok(await noHScroll(p), 'no sideways scroll on boot');
    await held.release();
    const me = await reg('w10_phone');
    const { g, ch } = await world(me);
    const q = await env.page(PHONE, auth(me));
    await q.evaluate((s) => localStorage.setItem('parley.selection', JSON.stringify(s)), { guildId: g.id, channelId: ch.id });
    const gw = await hold(q, '**/gateway?**');
    await q.reload();
    await q.waitForSelector('.app .boot.in-app .draft');
    assert.ok((await box(q, '.app .draft')).w >= 160, 'the figure in the reading area');
    assert.ok(await noHScroll(q), 'no sideways scroll while syncing');
    await gw.release();
    await q.waitForSelector('.msg');
    assert.ok(await noHScroll(q));
    console.log('w10 phone passed');
  }
} finally {
  await env.close();
}
