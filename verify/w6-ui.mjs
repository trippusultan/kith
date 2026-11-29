// Browser checks: one surface per run: node verify/w6-ui.mjs <controls|appearance|account|security|portal|profile|menu>
import { start, assert, DESKTOP } from './w5-browser.mjs';
import { totp } from '../client/features/mfa.js';
import { qr, qrPath } from '../client/qr.js';

const surface = process.argv[2];
const SURFACES = ['controls', 'appearance', 'account', 'security', 'portal', 'profile', 'menu'];
assert.ok(SURFACES.includes(surface), 'usage: node verify/w6-ui.mjs <' + SURFACES.join('|') + '>');

const env = await start();
const { call } = env;
const css = (p, sel, prop) => p.locator(sel).first().evaluate((el, prop) => getComputedStyle(el).getPropertyValue(prop).trim(), prop);
const userMenu = async (p, label) => {
  await p.click('.me button[aria-label="Account menu"]');
  await p.locator('.menu .menu-item', { hasText: new RegExp('^' + label + '$') }).click();
  await p.waitForSelector('dialog.dlg[open]');
};
const signedIn = async (who = 'w6_user') => {
  const u = (await call('POST', '/api/auth/register', { body: { username: who, password: 'w6password1' } })).body;
  const p = await env.page(DESKTOP, { token: u.token });
  await p.waitForSelector('.app .main-head');
  return { u, p };
};

try {
  if (surface === 'controls') {
    // a link on the sign-in page (the maker credit): text-coloured, underlined with the highlighter
    const p = await env.page(DESKTOP);
    await p.waitForSelector('.auth-foot .link');
    const accent = await p.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
    const rgb = (hex) => `rgb(${hex.match(/\w\w/g).map((x) => parseInt(x, 16)).join(', ')})`;
    assert.notEqual(await css(p, '.auth-foot .link', 'color'), rgb(accent), 'link text is not the accent');
    assert.equal(await css(p, '.auth-foot .link', 'text-decoration-color'), rgb(accent), 'link is underlined with the accent');
    assert.equal(await css(p, '.auth-foot .link', 'text-decoration-thickness'), '2px', 'the underline is a marker stroke');
    await p.context().close();

    const { p: q } = await signedIn();
    // a field section heading, a hint tied to its field, an autofill-proof field, a switch, a select with its own chevron
    await userMenu(q, 'Account settings');
    assert.ok(await q.locator('dialog .dlg-section').count() >= 3, 'dialog fields sit under section headings');
    const hintFor = await q.locator('#' + (await q.locator('dialog input[name=username]').getAttribute('aria-describedby'))).textContent();
    assert.match(hintFor, /letters/, 'the username hint is tied to its field');
    await q.keyboard.press('Escape');
    await userMenu(q, 'Appearance');
    const sw = q.locator('dialog input[name=compact]');
    assert.equal(await sw.getAttribute('role'), 'switch', 'checkboxes are switches');
    assert.equal(await sw.evaluate((el) => getComputedStyle(el).appearance), 'none', 'the switch is drawn, not native');
    const before = await sw.isChecked();
    await q.locator('dialog .field-check').click();
    assert.equal(await sw.isChecked(), !before, 'clicking the row toggles the switch');
    await q.keyboard.press('Escape');
    // a real select (the space's Notifications dialog) loses its platform chrome and draws a chevron
    await q.locator('.rail button[title="Create a space"], .rail .rail-btn').first().click();
    await q.waitForSelector('dialog.dlg[open] input[name=name]');
    await q.fill('dialog input[name=name]', 'Select Test'); await q.click('dialog .btn-primary');
    await q.waitForFunction(() => document.querySelector('.guild-label')?.textContent === 'Select Test');
    await q.click('.guild-name');
    await q.locator('.menu .menu-item', { hasText: /^Notifications$/ }).click();
    await q.waitForSelector('dialog.dlg[open] select');
    assert.equal(await q.locator('dialog select').evaluate((el) => getComputedStyle(el).appearance), 'none', 'the select has no platform chrome');
    assert.equal(await q.locator('dialog .select').evaluate((el) => getComputedStyle(el, '::after').content), '""', 'the select draws its own chevron');
    await q.keyboard.press('Escape');
    assert.ok(await q.evaluate(() => [...document.styleSheets].some((s) => { try { return [...s.cssRules].some((r) => /-webkit-autofill/.test(r.selectorText || '')); } catch { return false; } })), 'autofilled fields keep the theme');
    // a link styled as a button takes button colours, not the browser's link blue
    const colours = await q.evaluate(() => {
      const a = document.createElement('a'); a.className = 'btn'; a.href = 'https://example.invalid/'; a.textContent = 'x';
      const b = document.createElement('button'); b.className = 'btn'; b.textContent = 'y';
      document.body.append(a, b);
      const out = [getComputedStyle(a).color, getComputedStyle(b).color, getComputedStyle(a).textDecorationLine];
      a.remove(); b.remove();
      return out;
    });
    assert.equal(colours[0], colours[1], 'a.btn has the button colour'); assert.equal(colours[2], 'none', 'a.btn is not underlined');
  }

  if (surface === 'appearance') {
    const { p } = await signedIn();
    await userMenu(p, 'Appearance');
    const cards = p.locator('dialog .choice-cards .choice-opt');
    assert.equal(await cards.count(), 4, 'four theme cards');
    // each preview is painted in its own theme's tokens, whatever the page theme is
    const paper = await p.locator('dialog .choice-cards .ap-page').evaluateAll((els) => els.map((el) => `${el.dataset.theme}:${getComputedStyle(el).backgroundColor}`));
    const byTheme = Object.fromEntries(paper.map((s) => s.split(':')));
    assert.equal(new Set(Object.values(byTheme)).size, 3, `three different papers (${paper.join(' ')})`);
    assert.ok(byTheme.dusk && byTheme.light && byTheme.lamplight, 'graphite, midnight and daylight previews present');
    const segs = p.locator('dialog .choice-segments .choice-opt');
    assert.equal(await segs.count(), 5, 'five text sizes as one segmented choice');
    assert.equal(await p.locator('dialog input[name=compact]').getAttribute('role'), 'switch');
    assert.equal(await p.locator('dialog .ap-sample').count(), 1, 'a live sample');
    // choosing previews at once, Cancel puts it back
    const startTheme = await p.evaluate(() => document.documentElement.dataset.theme);
    const card = (name) => cards.filter({ has: p.locator('.choice-label').getByText(name, { exact: true }) });
    await card('Daylight').click();
    assert.equal(await p.evaluate(() => document.documentElement.dataset.theme), 'light', 'Daylight previews immediately');
    await segs.filter({ hasText: '18 px' }).click();
    assert.equal(await css(p, 'dialog .ap-sample p', 'font-size'), '18px', 'the sample follows the size');
    await p.click('dialog .dlg-actions .btn:not(.btn-primary)');
    await p.waitForSelector('dialog.dlg', { state: 'detached' });
    assert.equal(await p.evaluate(() => document.documentElement.dataset.theme), startTheme, 'Cancel restores the theme');
    // Save keeps the choice
    await userMenu(p, 'Appearance');
    await card('Midnight').click();
    await p.click('dialog .btn-primary');
    await p.waitForSelector('dialog.dlg', { state: 'detached' });
    assert.equal(await p.evaluate(() => document.documentElement.dataset.theme), 'dusk', 'Save keeps Midnight');
    assert.match(await p.evaluate(() => localStorage.getItem('parley.appearance')), /"theme":"dusk"/);
  }

  if (surface === 'account') {
    const { p } = await signedIn('w6_acct');
    await userMenu(p, 'Account settings');
    const heads = await p.locator('dialog .dlg-section').allTextContents();
    assert.deepEqual(heads.slice(0, 3), ['Sign-in name', 'Password', 'Confirm it’s you'], 'three form sections in order');
    const ac = await p.locator('dialog input').evaluateAll((els) => els.map((el) => `${el.name}=${el.autocomplete}`));
    assert.deepEqual(ac, ['username=username', 'password=new-password', 'confirm=new-password', 'current_password=current-password'], 'autocomplete tells the browser which password is which');
    await p.waitForSelector('dialog .acct-session');
    assert.equal(await p.locator('dialog .acct-session.current .hl').textContent(), 'this device', 'this device is highlighted');
    assert.ok(await p.locator('dialog .acct-session .acct-device svg').count() >= 1, 'each session shows its device');
    // still works: rename
    await p.fill('dialog input[name=username]', 'w6_acct2');
    await p.fill('dialog input[name=current_password]', 'w6password1');
    await p.click('dialog .btn-primary');
    await p.waitForSelector('dialog.dlg', { state: 'detached' });
    await p.waitForFunction(() => document.querySelector('.me-name')?.textContent === 'w6_acct2');
  }

  if (surface === 'security') {
    const { p } = await signedIn('w6_sec');
    await userMenu(p, 'Security');
    await p.fill('dialog input[name=password]', 'w6password1');
    await p.click('dialog .btn-primary');
    await p.waitForSelector('dialog .mfa-steps');
    const order = await p.evaluate(() => {
      const key = document.querySelector('dialog .mfa-secret-text'); const code = document.querySelector('dialog input[name=code]');
      return !!(key.compareDocumentPosition(code) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    assert.ok(order, 'the key comes before the code field');
    assert.equal(await p.locator('dialog .mfa-steps > li').count(), 2, 'two numbered steps');
    // the QR code draws exactly the tested encoding of the link the button opens, dark on light, big enough to scan
    const shown = await p.evaluate(() => {
      const svg = document.querySelector('dialog svg.mfa-qr'); if (!svg) return null;
      const box = svg.getBoundingClientRect();
      return { d: svg.querySelector('path').getAttribute('d'), view: svg.getAttribute('viewBox'), href: document.querySelector('dialog a.btn').getAttribute('href'),
        w: box.width, ink: getComputedStyle(svg.querySelector('path')).fill, paper: getComputedStyle(svg.querySelector('rect')).fill };
    });
    assert.ok(shown, 'a QR code is shown');
    const want = qr(shown.href);
    assert.equal(shown.d, qrPath(want), 'QR modules match the encoder for the otpauth link');
    assert.equal(shown.view, `0 0 ${want.size + 8} ${want.size + 8}`, 'four-module quiet zone');
    assert.ok(shown.w >= 140, 'QR at least 140px wide, got ' + shown.w);
    const lum = (c) => { const [r, g, b] = c.match(/\d+/g).map(Number); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    assert.ok(lum(shown.paper) - lum(shown.ink) > 200, 'dark modules on light paper: ' + shown.ink + ' on ' + shown.paper);
    const code = p.locator('dialog input[name=code]');
    assert.equal(await code.getAttribute('inputmode'), 'numeric'); assert.equal(await code.getAttribute('autocomplete'), 'one-time-code');
    assert.match(await css(p, 'dialog input[name=code]', 'font-family'), /mono|Cascadia|Consolas|Menlo/i, 'codes are set in mono');
    const linkColour = await css(p, 'dialog a.btn', 'color'); const btnColour = await css(p, 'dialog .dlg-actions .btn:not(.btn-primary)', 'color');
    assert.equal(linkColour, btnColour, 'Open in authenticator wears button colours');
    const secret = (await p.locator('dialog .mfa-secret-text').textContent()).replace(/\s+/g, '');
    await code.fill(totp(secret, Date.now()));
    await p.click('dialog .btn-primary');
    await p.waitForSelector('dialog .mfa-codes');
    const nums = await p.locator('dialog .mfa-codes .mfa-n').allTextContents();
    assert.ok(nums.length >= 8 && nums[0] === '01', `backup codes are numbered (${nums.length})`);
  }

  if (surface === 'portal') {
    const { p } = await signedIn('w6_dev');
    await userMenu(p, 'Developer portal');
    await p.waitForSelector('dialog .bots-empty');
    assert.equal(await p.locator('dialog .bots-demo p').count(), 2, 'the empty portal shows a command and its reply');
    assert.equal(await p.locator('dialog .bots-howto li').count(), 3, 'and three steps');
    await p.click('dialog .bots-empty .btn-primary');
    await p.waitForSelector('dialog.dlg[open] >> nth=1');
    const second = p.locator('dialog.dlg[open]').nth(1);
    await second.locator('input[name=name]').fill('Dice');
    await second.locator('input[name=username]').fill('w6dicebot');
    await second.locator('.btn-primary').click();
    await p.waitForSelector('dialog.dlg[open] input[name=token]');
    await p.locator('dialog.dlg[open]').last().locator('.dlg-actions .btn:not(.btn-primary)').click();
    await p.waitForSelector('dialog .bots-app');
    assert.equal(await p.locator('dialog .bots-app-name').first().evaluate((el) => el.firstChild.textContent), 'Dice');
    assert.equal(await p.locator('dialog .bots-app-user').first().textContent(), '@w6dicebot');
    assert.equal(await p.locator('dialog .bots-app-actions button').count(), 3, 'add, reset and delete');
    assert.match(await p.locator('dialog .bots-bar .dlg-section').textContent(), /^1 application$/);
  }

  if (surface === 'profile') {
    const { u, p } = await signedIn('w6_prof');
    await call('PATCH', '/api/users/@me/profile', { token: u.token, body: { bio: 'gardens on saturdays', pronouns: 'they/them', links: [{ label: 'site', url: 'https://example.org/' }] } }).catch(() => null);
    await p.click('.me button[aria-label="Account menu"]');
    await p.locator('.menu .menu-item', { hasText: /^View profile$/ }).click();
    await p.waitForSelector('dialog.pf-modal[open]');
    assert.ok(Number(await css(p, '.pf-modal .pf-name', 'font-weight')) >= 600, 'the name is set heavy');
    assert.match(await css(p, '.pf-modal .pf-user', 'font-family'), /mono|Cascadia|Consolas|Menlo/i, 'the handle is mono');
    const focus = await p.evaluate(() => document.activeElement?.className || document.activeElement?.tagName);
    assert.ok(!/pf-close/.test(focus), `the profile does not open on its close button (${focus})`);
    if (await p.locator('.pf-modal .pf-bio').count()) {
      assert.equal(await css(p, '.pf-modal .pf-bio', 'display'), 'grid', 'about sits in a gutter row');
      assert.match(await css(p, '.pf-modal .pf-label', 'font-family'), /mono|Cascadia|Consolas|Menlo/i, 'gutter labels are mono');
    }
    await p.keyboard.press('Escape');
    await p.waitForSelector('dialog.pf-modal', { state: 'detached' });
    await p.click('.me button[aria-label="Account menu"]');
    await p.locator('.menu .menu-item', { hasText: /^Edit profile$/ }).click();
    await p.waitForSelector('dialog.pf-dlg[open]');
    const rules = await p.locator('dialog.pf-dlg .pf-form > .dlg-section, dialog.pf-dlg .pf-set > legend').allTextContents();
    assert.ok(rules.length >= 6, `the editor is grouped under section rules (${rules.join(', ')})`);
    assert.equal(await css(p, 'dialog.pf-dlg .pf-set > legend', 'display'), 'flex', 'legends are drawn as section rules');
  }

  if (surface === 'menu') {
    const owner = (await call('POST', '/api/auth/register', { body: { username: 'w6_owner', password: 'w6password1' } })).body;
    await call('POST', '/api/guilds', { token: owner.token, body: { name: 'Allotment Society' } });
    const p = await env.page(DESKTOP, { token: owner.token });
    await p.waitForSelector('.app .main-head');
    await p.locator('.gicon', { hasText: /^A/ }).first().click();
    await p.waitForFunction(() => document.querySelector('.guild-label')?.textContent === 'Allotment Society');
    await p.click('.guild-name');
    await p.waitForSelector('.menu');
    assert.equal(await p.locator('.menu .menu-title').textContent(), 'Allotment Society', 'the menu is titled with the space');
    const heads = await p.locator('.menu .menu-head').allTextContents();
    assert.deepEqual(heads, ['People', 'Channels', 'Space', 'Moderation', 'You'], 'named sections in order');
    const rows = await p.locator('.menu .menu-item').evaluateAll((els) => els.map((el) => ({ t: el.textContent, icon: !!el.querySelector('svg.icon path[d]:not([d=""])'), danger: el.classList.contains('danger') })));
    assert.ok(rows.length >= 15, `the owner sees the full menu (${rows.length})`);
    assert.deepEqual(rows.filter((r) => !r.icon).map((r) => r.t), [], 'every item has an icon');
    assert.deepEqual(rows.filter((r) => /…|\.\.\.$/.test(r.t)).map((r) => r.t), [], 'no trailing ellipses');
    const firstDanger = rows.findIndex((r) => r.danger);
    assert.ok(firstDanger > 0 && rows.slice(firstDanger).every((r) => r.danger), 'destructive items are last');
    // arrow keys still walk every item and wrap
    const walk = [];
    for (let i = 0; i < rows.length; i++) { walk.push(await p.evaluate(() => document.activeElement.textContent)); await p.keyboard.press('ArrowDown'); }
    assert.deepEqual(walk, rows.map((r) => r.t), 'ArrowDown visits each item once, in order');
    assert.equal(await p.evaluate(() => document.activeElement.textContent), rows[0].t, 'and wraps to the first');
    await p.keyboard.press('Escape');
    assert.equal(await p.locator('.menu').count(), 0);
  }

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log(`w6 ${surface} passed`);
} finally {
  await env.close();
}
