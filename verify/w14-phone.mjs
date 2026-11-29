// The whole app on a phone: node verify/w14-phone.mjs [--report]
// Every surface is opened at 390x844 and 340x720 with touch emulation (no hover, a mobile viewport) and measured the same way:
//   edge     nothing visible past the screen edge, and the page never scrolls sideways
//   dialog   an open dialog sits inside the screen and its buttons can be reached
//   zoom     text fields at 16px or more, so iOS does not zoom in when one is focused
//   tap      buttons, menu rows and links at least 36 px high and 36 px wide (inline links in text excepted)
// --report prints every problem and exits 0, to take a baseline.
// --shots <dir> also saves each surface at 390x844 and a contact sheet; --light does it on a light device.
import fs from 'node:fs';
import path from 'node:path';
import { start, assert, settle } from './w5-browser.mjs';

const REPORT = process.argv.includes('--report');
const SHOTS = process.argv.includes('--shots') ? path.resolve(process.argv[process.argv.indexOf('--shots') + 1]) : null;
const colorScheme = process.argv.includes('--light') ? 'light' : 'dark';
const shots = [];
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const SIZES = [{ width: 390, height: 844 }, { width: 340, height: 720 }];
const MIN_TAP = 36;
const DLG = 'dialog[open]';

const env = await start();
const { call } = env;
const reg = async (username) => (await call('POST', '/api/auth/register', { body: { username, password: 'w14password1' } })).body;

// Measured in the page. Returns one line per problem, naming the element.
const audit = (p) => p.evaluate(({ MIN_TAP }) => {
  const vw = document.documentElement.clientWidth; const vh = innerHeight; const out = [];
  const name = (el) => {
    const label = el.getAttribute('aria-label') || el.getAttribute('title') || (el.textContent || '').trim().replace(/\s+/g, ' ');
    return `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}${label ? ` "${label.slice(0, 28)}"` : ''}`;
  };
  const modal = document.querySelector('dialog[open]');
  const shown = (el) => {
    if (modal && !modal.contains(el) && !el.closest('.menu, .toast-host, [popover]')) return false; // under a modal: inert
    if (el.closest('[inert]')) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    for (let a = el; a; a = a.parentElement) { const s = getComputedStyle(a); if (s.display === 'none' || s.visibility === 'hidden' || +s.opacity === 0) return false; }
    return true;
  };
  // an element cut by an ancestor that clips or scrolls sideways is that ancestor's business, not the screen's
  const clipped = (el) => {
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const s = getComputedStyle(a);
      if (s.overflowX !== 'visible') { const r = a.getBoundingClientRect(); if (r.right <= vw + 1 && r.left >= -1) return true; }
    }
    return false;
  };
  if (document.documentElement.scrollWidth > vw + 1) out.push(`edge: the page scrolls sideways (${document.documentElement.scrollWidth} > ${vw})`);
  const all = [...document.querySelectorAll('body *')].filter((el) => !(el instanceof SVGElement && el.ownerSVGElement));
  for (const el of all) {
    if (!shown(el)) continue;
    const r = el.getBoundingClientRect();
    if ((r.right > vw + 1 || r.left < -1) && !clipped(el)) out.push(`edge: ${name(el)} spans ${Math.round(r.left)}..${Math.round(r.right)} of ${vw}`);
  }
  if (modal) {
    const r = modal.getBoundingClientRect();
    if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) out.push(`dialog: ${name(modal.querySelector('h2') || modal)} is ${Math.round(r.width)}x${Math.round(r.height)} at ${Math.round(r.left)},${Math.round(r.top)} in ${vw}x${vh}`);
    for (const sc of [modal, ...modal.querySelectorAll('*')]) if (sc.scrollHeight > sc.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(sc).overflowY)) sc.scrollTop = sc.scrollHeight;
    const act = modal.querySelector('.dlg-actions button[type=submit], .dlg-actions button:last-child, .st-savebar button');
    if (act) { const a = act.getBoundingClientRect(); if (a.bottom > vh + 1 || a.top < 0) out.push(`dialog: the ${name(act)} button cannot be reached (top ${Math.round(a.top)} of ${vh})`); }
  }
  for (const el of all) {
    if (!shown(el)) continue;
    const field = el.matches('textarea, select, [contenteditable="true"], input:not([type]), input[type=text], input[type=search], input[type=password], input[type=email], input[type=url], input[type=number], input[type=tel], input[type=datetime-local], input[type=date], input[type=time]');
    if (field && parseFloat(getComputedStyle(el).fontSize) < 16) out.push(`zoom: ${name(el)} is ${getComputedStyle(el).fontSize}`);
    const tap = el.matches('button, [role=button], [role=menuitem], [role=tab], [role=option], select, summary, a[href], label.choice-opt, input[type=checkbox], input[type=radio]:not(.choice-input)');
    if (!tap || getComputedStyle(el).pointerEvents === 'none') continue;
    if (el.matches('a') && el.closest('p, .msg-text, .dlg-text, .st-lede, .st-help, li, .field-hint')) continue; // a link inside running text
    const r = el.getBoundingClientRect();
    // the area a finger can hit: the element, or a label wrapped round it
    const hit = el.closest('label') && el.matches('input') ? el.closest('label').getBoundingClientRect() : r;
    if (hit.height < MIN_TAP - 0.5 || hit.width < MIN_TAP - 0.5) out.push(`tap: ${name(el)} is ${Math.round(hit.width)}x${Math.round(hit.height)}`);
  }
  return [...new Set(out)];
}, { MIN_TAP });

try {
  // a space with every kind of channel, messages that stress the width, a member, a DM, a friend request and an event
  const mira = await reg('mira');
  const ana = await reg('anandi_raghunathan');
  const bo = await reg('bo_lindqvist');
  const g = (await call('POST', '/api/guilds', { token: mira.token, body: { name: 'Northside Book Club' } })).body;
  const inv = (await call('POST', `/api/guilds/${g.id}/invites`, { token: mira.token, body: {} })).body;
  for (const u of [ana, bo]) await call('POST', `/api/invites/${inv.code}`, { token: u.token });
  for (const [name, type] of [['announcements', 'announcement'], ['reading-room', 'voice'], ['main-hall', 'stage'], ['suggestions', 'forum'], ['a-channel-with-a-really-long-name-for-phones', 'text']]) {
    await call('POST', `/api/guilds/${g.id}/channels`, { token: mira.token, body: { name, type } });
  }
  const general = (await call('GET', `/api/guilds/${g.id}/channels`, { token: mira.token })).body.find((c) => c.name === 'general');
  for (const [who, content] of [
    [ana, 'Has anyone finished chapter four yet?'],
    [mira, 'Almost. Link for the reading list: https://example.org/a/very/long/path/that/does/not/break/on/its/own/reading-list-2026-final-version.html'],
    [bo, '```\nconst pages = books.flatMap((b) => b.chapters).filter((c) => c.read === false).map((c) => c.pages);\n```'],
    [ana, 'Supercalifragilisticexpialidocious_and_some_more_text_without_any_spaces_at_all_to_wrap'],
  ]) await call('POST', `/api/channels/${general.id}/messages`, { token: who.token, body: { content } });
  await call('POST', '/api/users/@me/channels', { token: mira.token, body: { recipient_id: ana.user.id } }).catch(() => {});
  await call('POST', `/api/users/@me/relationships`, { token: bo.token, body: { username: 'mira' } }).catch(() => {});

  const problems = [];
  for (const size of SIZES) {
    const tag = `${size.width}x${size.height}`;
    const check = async (p, what) => {
      await settle(p);
      const found = await audit(p);
      for (const f of found) { problems.push(`${tag} ${what}: ${f}`); if (REPORT) console.log(`  ${f}`); }
      console.log(`${tag} ${what}: ${found.length ? found.length + ' problem(s)' : 'ok'}`);
      if (SHOTS && size === SIZES[0]) { const file = path.join(SHOTS, `${colorScheme}-${String(shots.length).padStart(2, '0')}-${what.replace(/[^a-z0-9]+/gi, '-')}.png`); await p.screenshot({ path: file }); shots.push([what, file]); }
    };
    const esc = async (p) => { for (let i = 0; i < 3 && await p.locator(`${DLG}, .menu`).count(); i++) { await p.keyboard.press('Escape'); await settle(p); } };

    // signed out
    const out = await env.page(size, { touch: true, colorScheme });
    await out.waitForSelector('form');
    await check(out, 'sign-in');
    await out.context().close();

    const p = await env.page(size, { token: mira.token, touch: true, colorScheme });
    await p.waitForSelector('.app .main-head .nav-toggle');
    const drawer = async (open) => {
      const isOpen = await p.evaluate(() => document.querySelector('.app').classList.contains('nav-open'));
      if (isOpen !== open) { await p.click(open ? '.nav-toggle' : '.nav-close'); await settle(p); }
    };
    const go = async (name) => {
      await drawer(true);
      await p.locator('.chan-item', { hasText: name }).first().locator('.chan, button').first().click();
      await settle(p);
      await drawer(false);
    };
    const guildMenu = async (label) => {
      await drawer(true);
      await p.click('.guild-name');
      await p.waitForSelector('.menu');
      if (label) { await p.locator('.menu .menu-item', { hasText: label }).first().click(); await settle(p); }
    };
    await p.locator('.gicon', { hasText: /^NB/ }).first().evaluate((el) => el.click());
    await p.waitForFunction(() => document.querySelector('.chan.active'));
    await go('general');
    await p.waitForSelector('.msg');
    await check(p, 'chat');
    await p.locator('.composer-input').tap();
    await check(p, 'composer');
    await p.locator('.msg').first().locator('.msg-body, .msg-text, .msg-head').first().tap();
    await check(p, 'message actions');

    await drawer(true);
    await check(p, 'drawer');
    await p.locator('.chan-item', { hasText: 'announcements' }).first().locator('.chan-more').tap();
    await p.waitForSelector('.menu');
    await check(p, 'channel menu');
    await esc(p);
    await guildMenu();
    await check(p, 'space menu');
    await esc(p);

    for (const [what, open] of [
      ['create channel', async () => { await drawer(true); await p.click('button[aria-label="Create channel"]'); }],
      ['create event', () => guildMenu('Create event')],
      ['notifications', () => guildMenu('Notifications')],
      ['rename space', () => guildMenu('Rename space')],
      ['delete channel', async () => { await drawer(true); await p.locator('.chan-item', { hasText: 'announcements' }).first().locator('.chan-more').tap(); await p.locator('.menu .menu-item', { hasText: /^Delete/ }).click(); }],
      ['join with invite', async () => { await drawer(true); await p.click('button[aria-label="Join with invite code"]'); }],
      ['create space', async () => { await drawer(true); await p.click('button[aria-label="Create a space"]'); }],
    ]) {
      await open();
      await p.waitForSelector(DLG);
      await check(p, what);
      await esc(p);
    }

    // settings sheets
    for (const [what, open] of [
      ['account settings', async () => { await drawer(true); await p.click('.me button[aria-label="Account menu"]'); await p.locator('.menu .menu-item', { hasText: 'Account settings' }).click(); }],
      ['space settings', () => guildMenu('Space settings')],
      ['channel settings', async () => { await drawer(true); await p.locator('.chan-item', { hasText: 'general' }).first().locator('.chan-more').tap(); await p.locator('.menu .menu-item', { hasText: 'Edit channel' }).click(); }],
    ]) {
      await open();
      await p.waitForSelector(DLG);
      await check(p, what);
      await esc(p);
    }

    // panels from the header
    await go('general');
    for (const [what, sel] of [['members', 'button[aria-label="Members"]'], ['search', 'button[data-action="search"]'], ['pins', 'button[data-action="pins"]']]) {
      if (!await p.locator(sel).count()) { problems.push(`${tag} ${what}: no ${sel} in the header`); continue; }
      await p.locator(sel).first().tap();
      await check(p, what + ' panel');
      await esc(p);
      const close = p.locator('button[aria-label="Close panel"]');
      if (await close.count() && await close.first().isVisible()) { await close.first().tap(); await settle(p); }
    }
    await guildMenu('Events');
    await check(p, 'events panel');
    const close = p.locator('button[aria-label="Close panel"]');
    if (await close.count() && await close.first().isVisible()) { await close.first().tap(); await settle(p); }

    // other channel kinds
    for (const [what, name] of [['forum', 'suggestions'], ['voice', 'reading-room'], ['stage', 'main-hall'], ['long channel name', 'a-channel-with']]) {
      await go(name);
      await check(p, what);
    }

    // DMs and friends
    await drawer(true);
    await p.locator('.view-btn[data-view="@me"]').evaluate((el) => el.click());
    await settle(p);
    await drawer(false);
    await check(p, 'direct messages');
    await drawer(true);
    if (await p.locator('.fr-open').count()) {
      await p.locator('.fr-open').first().tap(); await settle(p); await drawer(false); await check(p, 'friends');
      const shut = p.locator('button[aria-label="Close panel"]');
      if (await shut.count() && await shut.first().isVisible()) { await shut.first().tap(); await settle(p); }
    }
    await drawer(true);
    await p.locator('button[aria-label="New group"]').first().tap();
    await p.waitForSelector(DLG);
    await check(p, 'new group');
    await esc(p);
    await p.context().close();
  }

  if (SHOTS) {
    // one sheet to look over: every surface side by side, labelled
    const sheet = await env.page({ width: 1600, height: 900 });
    await sheet.setContent(`<body style="margin:0;background:#888;font:13px sans-serif;display:grid;grid-template-columns:repeat(8,1fr);gap:6px;padding:6px">${shots.map(([w, f]) => `<figure style="margin:0"><img style="width:100%;display:block" src="data:image/png;base64,${fs.readFileSync(f).toString('base64')}"><figcaption>${w}</figcaption></figure>`).join('')}</body>`);
    await sheet.screenshot({ path: path.join(SHOTS, `sheet-${colorScheme}.png`), fullPage: true });
    await sheet.context().close();
    console.log(`${shots.length} shots in ${SHOTS}`);
  }
  const errors = env.errors.filter((e) => !/http 4\d\d \/api\/users\/@me\/relationships/.test(e));
  if (REPORT) {
    console.log('\n' + problems.length + ' problem(s):\n' + problems.join('\n'));
    console.log('page errors:', errors);
  } else {
    assert.deepEqual(problems, [], problems.length + ' problem(s) on a phone');
    assert.deepEqual(errors, [], 'no page errors');
    console.log('w14 phone passed');
  }
} finally {
  await env.close();
}
