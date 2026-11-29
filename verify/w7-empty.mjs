// Browser checks: the "no space yet" shell, one surface per run:
// node verify/w7-empty.mjs <welcome|rail|side|header|composer|themes|phone>
import fs from 'node:fs';
import { start, assert, box, noHScroll, settle, PHONE, DESKTOP } from './w5-browser.mjs';

const surface = process.argv[2];
const SURFACES = ['welcome', 'rail', 'side', 'header', 'composer', 'themes', 'phone'];
assert.ok(SURFACES.includes(surface), 'usage: node verify/w7-empty.mjs <' + SURFACES.join('|') + '>');

const env = await start();
const { call } = env;
const css = (p, sel, prop) => p.locator(sel).first().evaluate((el, prop) => getComputedStyle(el).getPropertyValue(prop).trim(), prop);
const user = async (who) => (await call('POST', '/api/auth/register', { body: { username: who, password: 'w7password1' } })).body;
const signedIn = async (who, viewport = DESKTOP, init) => {
  const u = await user(who);
  const p = await env.page(viewport, { token: u.token });
  if (init) await init(p);
  await p.waitForSelector('.app .main-head');
  return { u, p };
};
const newSpace = async (p, name) => {
  await p.click('.rail-create');
  await p.waitForSelector('dialog.dlg[open]');
  await p.fill('dialog input[name=name]', name);
  await p.click('dialog button[type=submit]');
  await p.waitForSelector('.welcome', { state: 'detached' });
  await p.waitForFunction((n) => document.querySelector('.guild-label')?.textContent === n, name);
  await settle(p);
};
// relative luminance of a computed rgb() colour
const lum = (rgb) => {
  const [r, g, b] = rgb.match(/[\d.]+/g).slice(0, 3).map((v) => { const c = Number(v) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

try {
  if (surface === 'welcome') {
    const { p } = await signedIn('w7_ada');
    const art = p.locator('.welcome .welcome-art');
    assert.equal(await art.getAttribute('role'), 'img', 'the drawing is an image to assistive tech');
    assert.ok((await art.getAttribute('aria-label')).length > 30, 'the drawing is described');
    assert.equal(await p.locator('.welcome-art .wa-initials').textContent(), 'WA', 'your bubble carries your initials');
    assert.notEqual(await css(p, '.welcome-art .wa-other', 'stroke-dasharray'), 'none', 'the other bubble is a dashed outline');
    assert.equal(await css(p, '.welcome-art .wa-other', 'fill'), 'none', 'the other bubble is empty');
    assert.equal(await css(p, '.welcome-art .wa-lens', 'fill'), 'none', 'the common ground is marked but empty');
    assert.equal(await p.locator('.welcome-art .wa-arm .wa-lead').count(), 1, 'a compass arm is still drawing the other voice');
    assert.equal(await p.locator('.welcome-art .wa-tick').count(), 1, 'the crossings are ticked');
    assert.equal(await p.locator('.welcome-art .wa-rule').count(), 1, 'drawn on a construction rule');
    const title = p.locator('#welcome-title');
    assert.equal(await title.textContent(), 'Every space starts with one voice.');
    assert.equal(await p.locator('.welcome').getAttribute('aria-labelledby'), 'welcome-title', 'the section is named by its heading');
    assert.ok((await p.locator('.welcome-copy').textContent()).includes('w7_ada'), 'the copy speaks to the reader by name');
    const ways = p.locator('.ways button.way');
    assert.equal(await ways.count(), 2, 'two ways in');
    const names = await ways.evaluateAll((els) => els.map((el) => el.querySelector('.way-title').textContent));
    assert.deepEqual(names, ['Start a space', 'Join with an invite']);
    // each way opens its dialog
    for (const [i, want] of [[0, 'Create a space'], [1, 'Join with invite code']]) {
      await ways.nth(i).click();
      await p.waitForSelector('dialog.dlg[open]');
      assert.equal((await p.locator('dialog.dlg[open] h2, dialog.dlg[open] .dlg-title').first().textContent()).trim(), want, `way ${i + 1} opens "${want}"`);
      await p.keyboard.press('Escape');
      await p.waitForSelector('dialog.dlg[open]', { state: 'detached' });
    }
    // keyboard: a way is reachable and shows the highlighter on its number
    await ways.nth(0).focus();
    await p.keyboard.press('Shift+Tab'); await p.keyboard.press('Tab'); await settle(p);
    const n = await css(p, '.way:focus-visible .way-n', 'background-color');
    const accent = await p.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
    assert.equal(n, `rgb(${accent.match(/\w\w/g).map((x) => parseInt(x, 16)).join(', ')})`, 'the focused way is marked with the highlighter');
    // starting a space from the welcome finishes the drawing: the welcome is gone
    await newSpace(p, 'Northside Readers');
    assert.equal(await p.locator('.welcome').count(), 0, 'the welcome leaves once a space exists');
  }

  if (surface === 'rail') {
    const { p } = await signedIn('w7_rail');
    assert.ok(await p.locator('.app').evaluate((el) => el.classList.contains('solo')), 'the shell knows there is no space');
    await p.waitForFunction(() => getComputedStyle(document.querySelector('.rail-brand .mark-lens')).fillOpacity === '0', null, { timeout: 3000 });
    assert.equal(await css(p, '.rail-brand .mark-lens', 'fill-opacity'), '0', 'the brand lens is empty with no space');
    assert.equal(await css(p, '.rail-create', 'border-top-style'), 'dashed', 'create reads as an empty slot');
    assert.equal(await css(p, '.rail-btn[aria-label="Join with invite code"]', 'border-top-style'), 'solid', 'join stays solid');
    assert.equal(await p.locator('.rail-create').getAttribute('aria-label'), 'Create a space');
    await newSpace(p, 'Lantern Club');
    assert.ok(!(await p.locator('.app').evaluate((el) => el.classList.contains('solo'))), 'solo drops with a space');
    await p.waitForFunction(() => getComputedStyle(document.querySelector('.rail-brand .mark-lens')).fillOpacity === '1', null, { timeout: 3000 });
    assert.equal(await css(p, '.rail-brand .mark-lens', 'fill-opacity'), '1', 'the brand lens fills once you have a space');
  }

  if (surface === 'side') {
    const { p } = await signedIn('w7_side');
    assert.equal(await p.locator('.guild-label').textContent(), 'No space yet');
    assert.ok(await p.locator('.guild-name').evaluate((el) => el.classList.contains('is-empty')), 'the header is in its quiet state');
    const muted = await p.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--muted').trim());
    assert.equal(await css(p, '.guild-name', 'color'), `rgb(${muted.match(/\w\w/g).map((x) => parseInt(x, 16)).join(', ')})`, 'the header is muted');
    assert.ok(await p.locator('.ghost-slot').isVisible(), 'the empty channel area shows the ghosts');
    assert.equal(await p.locator('.ghost-list').getAttribute('aria-hidden'), 'true', 'ghost rows are hidden from assistive tech');
    assert.equal(await p.locator('.ghost-row').count(), 4, 'four ghost rows');
    assert.ok(Number(await css(p, '.ghost-row', 'opacity')) < 0.7, 'ghost rows are faint');
    assert.ok(await p.locator('.ghost-note').isVisible(), 'the caption is shown and read');
    assert.equal(await p.locator('.me-name, .me .me-text > :first-child').first().textContent(), 'w7_side', 'the user panel names you');
    assert.ok((await p.locator('.me-avatar').textContent()).trim().length > 0, 'the avatar shows initials');
    assert.ok(await p.locator('.me .dot').isVisible(), 'the status dot shows');
    assert.notEqual(await p.locator('.me').evaluate((el) => getComputedStyle(el, '::before').content), 'none', 'the highlighter ticks your row');
    await p.click('.me button[aria-label="Account menu"]');
    await p.waitForSelector('.menu .menu-item');
    assert.ok(await p.locator('.menu .menu-item').count() >= 2, 'the account menu still opens');
    await p.keyboard.press('Escape');
    await newSpace(p, 'Quiet Hours');
    assert.ok(await p.locator('.ghost-slot').isHidden(), 'ghosts leave once a space exists');
    assert.ok(!(await p.locator('.guild-name').evaluate((el) => el.classList.contains('is-empty'))), 'header returns to normal');
  }

  if (surface === 'header') {
    const { p } = await signedIn('w7_head');
    assert.equal(await p.locator('.main-head .chan-title').textContent(), 'Welcome, w7_head', 'greets by name');
    assert.equal(await p.locator('.main-head .head-note').textContent(), 'no space yet', 'states the fact');
    await newSpace(p, 'Hill Walkers');
    await p.waitForFunction(() => document.querySelector('.main-head .chan-title')?.textContent !== 'Welcome, w7_head');
    assert.equal(await p.locator('.main-head .head-note').count(), 0, 'no note once there is a space');
    assert.ok((await p.locator('.main-head .chan-title').textContent()).length > 0, 'the channel title shows');
  }

  if (surface === 'composer') {
    const { p } = await signedIn('w7_comp');
    assert.ok(await p.locator('.composer').evaluate((el) => el.classList.contains('idle')), 'the composer is idle');
    assert.ok(await p.locator('.composer-actions').isHidden(), 'no action icons with nowhere to send');
    assert.ok(await p.locator('.composer button[type=submit]').isHidden(), 'no Send with nowhere to send');
    assert.ok(await p.locator('.composer-input').isDisabled(), 'the input is disabled');
    assert.match(await p.locator('.composer-input').getAttribute('placeholder'), /start or join a space/i, 'the placeholder says where to go');
    assert.equal(await css(p, '.composer.idle .composer-row', 'border-top-style'), 'dashed', 'drawn as a ruled line');
    await newSpace(p, 'Garden Plot');
    await p.waitForFunction(() => !document.querySelector('.composer').classList.contains('idle'));
    assert.ok(await p.locator('.composer-input').isEnabled(), 'the input is live');
    assert.ok(await p.locator('.composer button[type=submit]').isVisible(), 'Send is back');
    assert.ok(await p.locator('.composer-actions').isVisible(), 'the actions are back');
    assert.equal(await p.locator('.composer-input').getAttribute('placeholder'), 'Write a message');
  }

  if (surface === 'themes') {
    // motion: the compass sweeps, and stops under reduced motion, resting with everything drawn
    const { p } = await signedIn('w7_motion');
    assert.match(await css(p, '.wa-arm', 'animation-name'), /wa-sweep/, 'the arm sweeps');
    const calm = await env.page(DESKTOP, { token: (await user('w7_calm')).token });
    await calm.emulateMedia({ reducedMotion: 'reduce' });
    await calm.waitForSelector('.welcome');
    assert.equal(await css(calm, '.wa-arm', 'animation-name'), 'none', 'the arm rests under reduced motion');
    assert.equal(await calm.evaluate(() => document.querySelector('.welcome-art').getAnimations({ subtree: true }).length), 0, 'nothing runs');
    for (const sel of ['.wa-arm', '.wa-other', '.wa-tick', '.wa-initials']) assert.equal(await css(calm, sel, 'opacity'), '1', sel + ' drawn at rest');
    assert.equal(Number(await css(calm, '.wa-you', 'stroke-dashoffset').then(parseFloat)), 0, 'your voice fully inked');
    // every theme: the heading and your bubble read against the page
    for (const theme of ['lamplight', 'dusk', 'light']) {
      const { p: q } = await signedIn('w7_' + theme, DESKTOP, (pg) => pg.context().addInitScript((t) => localStorage.setItem('parley.appearance', JSON.stringify({ theme: t })), theme));
      await q.reload(); await q.waitForSelector('.welcome');
      const bg = await css(q, '.main', 'background-color');
      const page = bg === 'rgba(0, 0, 0, 0)' ? await css(q, 'body', 'background-color') : bg;
      const head = contrast(await css(q, '.welcome-title', 'color'), page);
      const ink = contrast(await css(q, '.welcome-art .wa-you', 'stroke'), page);
      assert.ok(head >= 7, `${theme}: heading contrast ${head.toFixed(1)}`);
      assert.ok(ink >= 4.5, `${theme}: your bubble contrast ${ink.toFixed(1)}`);
      assert.ok(contrast(await css(q, '.way-desc', 'color'), page) >= 4.5, `${theme}: way descriptions are readable`);
    }
    // no colour typed outside the tokens in the empty-shell rules
    const src = fs.readFileSync(new URL('../client/style.css', import.meta.url), 'utf8');
    const from = src.indexOf('/* Before any space'); const to = src.indexOf('.rail-create:hover');
    assert.ok(from > 0 && to > from, 'empty-shell block found');
    const block = src.slice(from, to) + src.slice(src.indexOf('/* with nothing open the composer'), src.indexOf('.composer .btn {'));
    assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(block), 'empty-shell rules use theme tokens only');
  }

  if (surface === 'phone') {
    const { p } = await signedIn('w7_phone', PHONE);
    await p.waitForSelector('.welcome');
    assert.ok(await noHScroll(p), 'no horizontal scroll');
    const ways = await p.locator('.way').evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width }; }));
    const wel = await box(p, '.welcome');
    assert.ok(ways[1].y > ways[0].y, 'the ways stack');
    assert.ok(ways.every((w) => w.w >= wel.w - 48 - 1), `the ways run full width (${ways.map((w) => w.w)})`);
    const art = await box(p, '.welcome-art');
    assert.ok(art.right <= PHONE.width && art.w >= 160, `the drawing fits (${art.w})`);
    await p.click('.nav-toggle');
    await p.waitForFunction(() => document.querySelector('.app').classList.contains('nav-open'));
    await settle(p);
    assert.ok(await p.locator('.ghost-note').isVisible(), 'the drawer shows the empty sidebar');
    assert.ok(await p.locator('.rail-create').isVisible(), 'the drawer shows the rail');
    assert.ok(await noHScroll(p), 'no horizontal scroll with the drawer open');
  }

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log(`w7 ${surface} passed`);
} finally {
  await env.close();
}
