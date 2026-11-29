// Browser checks: the space and channel settings sheets, one surface per run:
// node verify/w9-settings.mjs <shell|scope|profile|roles|lists|danger|channel|themes|phone>
import fs from 'node:fs';
import { start, assert, box, noHScroll, settle, PHONE, DESKTOP } from './w5-browser.mjs';

const surface = process.argv[2];
const SURFACES = ['shell', 'scope', 'profile', 'roles', 'lists', 'danger', 'channel', 'themes', 'phone'];
assert.ok(SURFACES.includes(surface), 'usage: node verify/w9-settings.mjs <' + SURFACES.join('|') + '>');

const env = await start();
const { call } = env;
const reg = async (username) => (await call('POST', '/api/auth/register', { body: { username, password: 'w9password1' } })).body;
const css = (p, sel, prop, pseudo = null) => p.locator(sel).first().evaluate((el, [prop, pseudo]) => getComputedStyle(el, pseudo).getPropertyValue(prop).trim(), [prop, pseudo]);
const token = (p, name) => p.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
const rgb = (hex) => `rgb(${hex.match(/\w\w/g).map((x) => parseInt(x, 16)).join(', ')})`;
const texts = (p, sel) => p.locator(sel).evaluateAll((els) => els.map((el) => el.textContent.trim()));
const attrs = (p, sel, a) => p.locator(sel).evaluateAll((els, a) => els.map((el) => el.getAttribute(a)), a);
const lum = (c) => {
  const [r, g, b] = c.match(/[\d.]+/g).slice(0, 3).map((v) => { const x = Number(v) / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

const SHEET = 'dialog.st-sheet[open]';
const current = (p) => p.locator(`${SHEET} .st-tab[aria-current="page"]`).getAttribute('data-section');
const sections = (p) => attrs(p, `${SHEET} .st-tab`, 'data-section');

const open = async (u, viewport = DESKTOP, theme) => {
  const p = await env.page(viewport, { token: u.token });
  if (theme) { await p.evaluate((t) => localStorage.setItem('parley.appearance', JSON.stringify({ theme: t })), theme); await p.reload(); }
  await p.waitForSelector('.app .main-head');
  return p;
};
const drawer = async (p) => {
  const t = p.locator('.nav-toggle');
  if (await t.isVisible() && await t.getAttribute('aria-expanded') !== 'true') { await t.click(); await settle(p); }
};
const menuLabels = async (p) => {
  await drawer(p);
  await p.click('.guild-name'); await p.waitForSelector('.menu');
  const out = await texts(p, '.menu .menu-item');
  await p.keyboard.press('Escape'); await settle(p);
  return out;
};
const guildMenu = async (p, label) => {
  await drawer(p);
  await p.click('.guild-name'); await p.waitForSelector('.menu');
  await p.locator('.menu .menu-item', { hasText: new RegExp('^' + label + '$') }).click();
  await p.waitForSelector(SHEET); await settle(p);
};
const chanMenu = async (p, cid, label) => {
  await drawer(p);
  await p.hover(`.chan-item[data-channel-id="${cid}"]`);
  await p.click(`.chan-item[data-channel-id="${cid}"] .chan-more`); await p.waitForSelector('.menu');
  await p.locator('.menu .menu-item', { hasText: new RegExp('^' + label + '…?$') }).click();
  await p.waitForSelector(SHEET); await settle(p);
};
const tab = async (p, id) => { await p.locator(`${SHEET} .st-tab[data-section="${id}"]`).click(); await settle(p); };
const confirmTop = async (p, accept) => {
  const dlg = p.locator('dialog.dlg[open]:not(.st-sheet)');
  await dlg.waitFor();
  const title = (await dlg.locator('h2').textContent()).trim();
  await dlg.locator(accept ? 'button[type=submit]' : 'button[type=button]').click();
  await dlg.waitFor({ state: 'detached' });
  return title;
};
const closeSheet = async (p) => { await p.keyboard.press('Escape'); await p.waitForSelector(SHEET, { state: 'detached' }); await settle(p); };

// mira owns "Northside Readers": anandi holds Stewards (manage space, channels, bans), bo holds Wardens (bans only),
// cyd holds nothing; devraj is banned with a reason. #book-talk is private, in "reading", with a topic and slowmode.
async function world() {
  const me = await reg('mira');
  const [ana, bo, cyd, dev] = await Promise.all(['anandi', 'bo_lindqvist', 'cyd', 'devraj'].map(reg));
  const t = { token: me.token };
  const g = (await call('POST', '/api/guilds', { ...t, body: { name: 'Northside Readers' } })).body;
  const inv = (await call('POST', `/api/guilds/${g.id}/invites`, t)).body;
  for (const u of [ana, bo, cyd, dev]) await call('POST', `/api/invites/${inv.code}`, { token: u.token });
  await call('PATCH', `/api/guilds/${g.id}/settings`, { ...t, body: { description: 'A slow book club on the north side.' } });
  const stew = (await call('POST', `/api/guilds/${g.id}/roles`, { ...t, body: { name: 'Stewards', color: '#7fb069', permissions: ['manage_guild', 'manage_channels', 'ban_members'] } })).body;
  const readers = (await call('POST', `/api/guilds/${g.id}/roles`, { ...t, body: { name: 'Readers', permissions: ['manage_messages'] } })).body;
  const wardens = (await call('POST', `/api/guilds/${g.id}/roles`, { ...t, body: { name: 'Wardens', permissions: ['ban_members'] } })).body;
  await call('PUT', `/api/guilds/${g.id}/members/${ana.user.id}/roles/${stew.id}`, t);
  await call('PUT', `/api/guilds/${g.id}/members/${bo.user.id}/roles/${wardens.id}`, t);
  const limited = (await call('POST', `/api/guilds/${g.id}/invites/advanced`, { ...t, body: { max_age: 3600, max_uses: 5 } })).body;
  await call('PUT', `/api/guilds/${g.id}/bans/${dev.user.id}`, { ...t, body: { reason: 'posted spam links', delete_message_seconds: 0 } });
  const cat = (await call('POST', `/api/guilds/${g.id}/categories`, { ...t, body: { name: 'reading' } })).body;
  const ch = (await call('POST', `/api/guilds/${g.id}/channels`, { ...t, body: { name: 'book-talk', type: 'text' } })).body;
  await call('PATCH', `/api/channels/${ch.id}/settings`, { ...t, body: { topic: 'This month: The Remains of the Day.', slowmode: 30, category_id: cat.id } });
  await call('PUT', `/api/channels/${ch.id}/overwrites/${g.id}`, { ...t, body: { type: 'everyone', allow: [], deny: ['view_channel'] } });
  await call('PUT', `/api/channels/${ch.id}/overwrites/${stew.id}`, { ...t, body: { type: 'role', allow: ['view_channel', 'send_messages'], deny: [] } });
  return { me, ana, bo, cyd, dev, g, stew, readers, wardens, inv, limited, cat, ch };
}

try {
  if (surface === 'shell') {
    const w = await world();
    const p = await open(w.me);
    await guildMenu(p, 'Space settings');
    assert.equal((await p.locator(`${SHEET} .st-who-name`).textContent()).trim(), 'Northside Readers', 'the header names the space');
    assert.equal((await p.locator(`${SHEET} .st-kicker`).first().textContent()).trim(), 'space settings');
    assert.deepEqual(await sections(p), ['profile', 'roles', 'invites', 'bans', 'audit', 'delete-space'], 'the owner sees every section, the danger zone last');
    assert.equal(await current(p), 'profile');
    assert.equal(await p.locator(`${SHEET} .st-tab[aria-current]`).count(), 1, 'exactly one section is current');
    assert.equal(await css(p, `${SHEET} .st-tab[aria-current="page"]`, 'background-color', '::before'), rgb(await token(p, '--accent')), 'the open section carries the highlighter');
    assert.deepEqual(await texts(p, `${SHEET} .st-group-label`), ['the space', 'people', 'record', 'danger zone'], 'sections are grouped under mono labels');
    assert.equal(await css(p, `${SHEET} .st-group-label`, 'font-family'), await token(p, '--mono'));
    assert.ok(await p.locator(`${SHEET} .st-group.is-danger .st-tab.danger[data-section="delete-space"]`).count() === 1, 'the danger zone is its own group');
    const pane = await box(p, `${SHEET} .st-pane`); const nav = await box(p, `${SHEET} .st-nav`);
    assert.ok(nav.right <= pane.x + 1, 'navigation sits beside the section');
    await tab(p, 'bans');
    assert.equal(await current(p), 'bans');
    assert.equal((await p.locator(`${SHEET} .st-title`).textContent()).trim(), 'Bans', 'the section title follows the navigation');
    assert.equal(await p.locator(SHEET).getAttribute('aria-labelledby'), await p.locator(`${SHEET} .st-title`).getAttribute('id'), 'the sheet is named by its title');
    await p.keyboard.press('Escape');
    await p.waitForSelector(SHEET, { state: 'detached' });
    assert.ok(await p.evaluate(() => document.activeElement?.classList.contains('guild-name')), 'Escape returns focus to the space name');
    for (const [label, id] of [['Roles', 'roles'], ['Invites', 'invites'], ['Bans', 'bans'], ['Audit log', 'audit']]) {
      await guildMenu(p, label);
      assert.equal(await current(p), id, `${label} opens the sheet at its own section`);
      assert.equal(await p.locator('dialog.st-sheet').count(), 1, 'one sheet at a time');
      await closeSheet(p);
    }
    assert.equal(await p.locator('.panel-head').count(), 0, 'no side panel is used for settings any more');
    assert.deepEqual(env.errors, [], 'no page errors');
    console.log('w9 shell passed');
  }

  else if (surface === 'scope') {
    const w = await world();
    const bo = await open(w.bo);
    const boMenu = await menuLabels(bo);
    assert.ok(boMenu.includes('Space settings') && boMenu.includes('Bans'), 'a member who may ban is offered the sheet');
    assert.ok(!boMenu.includes('Roles') && !boMenu.includes('Audit log') && !boMenu.includes('Invites'), 'and nothing they may not use');
    await guildMenu(bo, 'Space settings');
    assert.deepEqual(await sections(bo), ['bans', 'leave-space'], 'only Bans and Leave space');
    assert.equal(await current(bo), 'bans', 'it opens where they can work');
    const cyd = await open(w.cyd);
    const cydMenu = await menuLabels(cyd);
    for (const label of ['Space settings', 'Roles', 'Invites', 'Bans', 'Audit log']) assert.ok(!cydMenu.includes(label), `a plain member is not offered ${label}`);
    assert.ok(cydMenu.includes('Leave space'), 'a plain member can still leave from the menu');
    const ana = await open(w.ana);
    await guildMenu(ana, 'Space settings');
    assert.deepEqual(await sections(ana), ['profile', 'invites', 'bans', 'leave-space'], 'a steward sees what Stewards grants');
    assert.deepEqual(env.errors, [], 'no page errors');
    console.log('w9 scope passed');
  }

  else if (surface === 'profile') {
    const w = await world();
    const p = await open(w.me);
    await guildMenu(p, 'Space settings');
    const name = p.locator(`${SHEET} input.st-input`).first();
    const desc = p.locator(`${SHEET} textarea.st-input`);
    assert.equal((await p.locator('.gp-name').textContent()).trim(), 'Northside Readers', 'the preview shows the space');
    assert.equal((await p.locator('.gp-desc').textContent()).trim(), 'A slow book club on the north side.');
    assert.equal((await p.locator('.gp-icon').textContent()).trim(), 'NR', 'no icon yet: the initials stand in');
    assert.equal(await css(p, '.gp-banner', 'border-top-style'), 'dashed', 'no banner yet is a dashed slot');
    assert.ok(await p.locator(`${SHEET} .st-savebar`).isHidden(), 'no save bar before anything changes');
    await name.fill('Northside Readers Club');
    assert.equal((await p.locator('.gp-name').textContent()).trim(), 'Northside Readers Club', 'the preview follows typing before saving');
    const nameField = p.locator(`${SHEET} .st-field`).first();
    assert.ok(await nameField.evaluate((el) => el.classList.contains('is-changed')), 'the edited field is marked');
    assert.equal(await nameField.evaluate((el) => getComputedStyle(el).borderLeftStyle), 'dashed', 'dashed: not saved yet');
    assert.ok(await p.locator(`${SHEET} .st-savebar`).isVisible(), 'the save bar appears');
    assert.equal(await css(p, `${SHEET} .st-savebar`, 'border-top-style'), 'dashed');
    await p.locator(`${SHEET} .st-savebar .st-word`, { hasText: 'reset' }).click();
    assert.equal(await name.inputValue(), 'Northside Readers', 'reset restores the saved name');
    assert.ok(await p.locator(`${SHEET} .st-savebar`).isHidden(), 'and the bar goes');
    // leaving with unsaved edits asks first
    await desc.fill('One book a month, tea on Thursdays.');
    await p.locator(`${SHEET} .st-tab[data-section="roles"]`).click();
    assert.equal(await confirmTop(p, false), 'Discard unsaved changes?', 'switching section asks');
    assert.equal(await current(p), 'profile', 'cancel stays');
    assert.equal(await desc.inputValue(), 'One book a month, tea on Thursdays.', 'with the edit intact');
    await p.keyboard.press('Escape');
    assert.equal(await confirmTop(p, false), 'Discard unsaved changes?', 'closing asks too');
    assert.equal(await p.locator(SHEET).count(), 1, 'and cancel keeps the sheet');
    // save
    await name.fill('Northside Readers Club');
    await p.locator(`${SHEET} .st-save`).click();
    await p.locator(`${SHEET} .st-savebar`).waitFor({ state: 'hidden' });
    assert.equal(await p.locator(`${SHEET} .st-field.is-changed`).count(), 0, 'saved: nothing is marked any more');
    await closeSheet(p);
    await p.reload(); await p.waitForSelector('.app .main-head');
    assert.equal((await p.locator('.guild-name').textContent()).trim(), 'Northside Readers Club', 'the name reached the server');
    await guildMenu(p, 'Space settings');
    assert.equal(await p.locator(`${SHEET} textarea.st-input`).inputValue(), 'One book a month, tea on Thursdays.', 'the description reached the server');
    // switching with a confirmed discard
    await p.locator(`${SHEET} textarea.st-input`).fill('changed again');
    await p.locator(`${SHEET} .st-tab[data-section="roles"]`).click();
    await confirmTop(p, true);
    await p.waitForFunction(() => document.querySelector('dialog.st-sheet .st-tab[aria-current]')?.dataset.section === 'roles', null, { timeout: 4000 }).catch(() => {});
    assert.equal(await current(p), 'roles', 'discard moves on');
    assert.deepEqual(env.errors, [], 'no page errors');
    console.log('w9 profile passed');
  }

  else if (surface === 'roles') {
    const w = await world();
    const p = await open(w.me);
    const serverRoles = async () => (await call('GET', `/api/guilds/${w.g.id}/roles`, { token: w.me.token })).body;
    const listed = (await serverRoles()).roles || (await serverRoles());
    assert.ok(Array.isArray(listed), 'roles endpoint answers');
    await guildMenu(p, 'Roles');
    const row = (n) => p.locator(`${SHEET} .mod-role`, { hasText: n });
    assert.equal(await p.locator(`${SHEET} .mod-role`).count(), 3);
    assert.equal((await row('Stewards').locator('.mod-role-n').textContent()).trim(), '1 person · 3 permissions', 'holders and permissions are counted');
    assert.equal((await row('Readers').locator('.mod-role-n').textContent()).trim(), '0 people · 1 permission');
    assert.equal(await row('Stewards').locator('.mod-swatch').evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(127, 176, 105)', 'the swatch is the role colour');
    assert.equal(await row('Readers').locator('.mod-swatch').evaluate((el) => getComputedStyle(el).borderTopStyle), 'dashed', 'no colour is a dashed ring');
    assert.equal(await css(p, `${SHEET} .mod-new`, 'border-top-style'), 'dashed', 'making a role is a dashed row');
    // create
    await p.click(`${SHEET} .mod-new`);
    assert.equal((await p.locator(`${SHEET} .st-title`).textContent()).trim(), 'New role');
    assert.deepEqual(await texts(p, `${SHEET} .mod-perm-group .st-sub`), ['the space', 'people', 'messages'], 'permissions are grouped');
    assert.equal(await p.locator(`${SHEET} .mod-perm .switch`).count(), 12, 'every permission is offered');
    await p.fill('#mod-name', 'Lantern keepers');
    await p.check('#mod-has-color');
    await p.locator('#mod-color').evaluate((el) => { el.value = '#5b8bd9'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    assert.equal(await p.locator('.mod-sample').evaluate((el) => getComputedStyle(el).color), 'rgb(91, 139, 217)', 'a name is previewed in the colour');
    await p.locator(`${SHEET} .mod-perm .switch[data-perm="manage_messages"]`).check();
    assert.ok(await p.locator(`${SHEET} .mod-perm.is-changed`).count() === 1, 'the changed permission is marked');
    await p.click(`${SHEET} .st-save`);
    await p.locator(`${SHEET} .mod-role`, { hasText: 'Lantern keepers' }).waitFor();
    let made = (await serverRoles()); made = (made.roles || made).find((r) => r.name === 'Lantern keepers');
    assert.ok(made && made.color === '#5b8bd9' && made.permissions.join() === 'manage_messages', 'the new role reached the server: ' + JSON.stringify(made));
    // edit
    await row('Readers').click();
    assert.equal((await p.locator(`${SHEET} .st-title`).textContent()).trim(), 'Readers');
    assert.ok(await p.locator(`${SHEET} .st-savebar`).isHidden(), 'no bar until something changes');
    await p.fill('#mod-name', 'Readers circle');
    await p.click(`${SHEET} .st-save`);
    await p.locator(`${SHEET} .mod-role`, { hasText: 'Readers circle' }).waitFor();
    assert.ok((((await serverRoles()).roles) || (await serverRoles())).some((r) => r.name === 'Readers circle'), 'the rename reached the server');
    // back with unsaved changes asks
    await row('Wardens').click();
    await p.locator(`${SHEET} .mod-perm .switch[data-perm="kick_members"]`).check();
    await p.click(`${SHEET} .mod-back`);
    assert.equal(await confirmTop(p, true), 'Discard unsaved changes?', 'going back with edits asks');
    // delete
    await row('Lantern keepers').click();
    await p.locator(`${SHEET} .mod-del .st-word`).click();
    await confirmTop(p, true);
    await p.waitForFunction(() => document.querySelectorAll('dialog.st-sheet .mod-role').length === 3 && ![...document.querySelectorAll('dialog.st-sheet .mod-role')].some((el) => el.textContent.includes('Lantern keepers')));
    assert.ok(!(((await serverRoles()).roles) || (await serverRoles())).some((r) => r.name === 'Lantern keepers'), 'the delete reached the server');
    // an empty space shows ghosts
    const eli = await reg('eli');
    await call('POST', '/api/guilds', { token: eli.token, body: { name: 'Quiet room' } });
    const q = await open(eli);
    await guildMenu(q, 'Roles');
    assert.equal(await q.locator(`${SHEET} .ghost .ghost-list[aria-hidden="true"]`).count(), 1, 'no roles: ghosts, hidden from assistive tech');
    assert.match(await q.locator(`${SHEET} .ghost-note`).textContent(), /No roles yet\. A role gives/);
    assert.deepEqual(env.errors, [], 'no page errors');
    console.log('w9 roles passed');
  }

  else if (surface === 'lists') {
    const w = await world();
    const p = await open(w.me);
    // invites
    await guildMenu(p, 'Invites');
    const invRow = (code) => p.locator(`${SHEET} .inv-row[data-code="${code}"]`);
    await invRow(w.limited.code).waitFor();
    assert.equal(await invRow(w.limited.code).locator('.inv-meter').count(), 1, 'a limited link has a uses meter');
    assert.match(await invRow(w.limited.code).locator('.inv-meta').textContent(), /by mira · 0 of 5 uses · expires in /);
    assert.equal(await invRow(w.inv.code).locator('.inv-meter').count(), 0, 'an unlimited one does not');
    assert.equal(await css(p, `${SHEET} .inv-code`, 'font-family'), await token(p, '--mono'), 'codes read in mono');
    await invRow(w.limited.code).locator('.st-word.danger').click();
    await confirmTop(p, true);
    await invRow(w.limited.code).waitFor({ state: 'detached' });
    const codes = (await call('GET', `/api/guilds/${w.g.id}/invites`, { token: w.me.token })).body.map((i) => i.code);
    assert.ok(!codes.includes(w.limited.code), 'revoke reached the server');
    await p.click(`${SHEET} .inv-new`);
    const made = p.locator('dialog.dlg[open]:not(.st-sheet)');
    await made.waitFor();
    assert.equal((await made.locator('h2').textContent()).trim(), 'Invite people', 'a new link opens the create flow');
    await made.locator('button[type=submit]').click();
    await p.locator('dialog.dlg[open]:not(.st-sheet) h2', { hasText: 'Invite link' }).waitFor();
    await p.locator('dialog.dlg[open]:not(.st-sheet) button[type=button]').click();
    await p.waitForFunction(() => document.querySelectorAll('dialog.st-sheet .inv-row').length === 2);
    // bans
    await tab(p, 'bans');
    const ban = p.locator(`${SHEET} .bans-row`);
    await ban.first().waitFor();
    assert.equal((await ban.locator('.st-row-title').textContent()).trim(), 'devraj');
    assert.equal((await ban.locator('.bans-reason').textContent()).trim(), '“posted spam links”', 'the reason is quoted');
    assert.match(await ban.locator('.bans-meta').textContent(), /^banned by mira · \S.*\d{4}$/, 'who banned and when');
    await ban.locator('.st-word', { hasText: 'lift ban' }).click();
    await p.locator(`${SHEET} .ghost`).waitFor();
    assert.match(await p.locator(`${SHEET} .ghost-note`).textContent(), /Nobody is banned\. A ban removes/, 'no bans: ghosts with the rule');
    assert.deepEqual((await call('GET', `/api/guilds/${w.g.id}/bans`, { token: w.me.token })).body, [], 'lifting reached the server');
    // audit
    await tab(p, 'audit');
    await p.locator(`${SHEET} .audit-row`).first().waitFor();
    assert.equal((await p.locator(`${SHEET} .audit-day .st-sub`).first().textContent()).trim(), 'today', 'grouped by day');
    for (const t of await texts(p, `${SHEET} .audit-when`)) assert.match(t, /\d{1,2}[:.]\d{2}/, 'each line has its time');
    const lines = await texts(p, `${SHEET} .audit-what`);
    assert.ok(lines.includes('mira banned devraj for “posted spam links”'), 'lines read as sentences: ' + lines.join(' / '));
    assert.ok(lines.includes('mira lifted the ban on devraj'), 'newest first, including what just happened');
    await p.selectOption(`${SHEET} #audit-filter`, 'member_ban');
    await p.waitForFunction(() => [...document.querySelectorAll('dialog.st-sheet .audit-what')].every((el) => / banned /.test(el.textContent)) && document.querySelectorAll('dialog.st-sheet .audit-what').length > 0);
    // empty invites and audit in a fresh space
    const eli = await reg('eli');
    await call('POST', '/api/guilds', { token: eli.token, body: { name: 'Quiet room' } });
    const q = await open(eli);
    await guildMenu(q, 'Invites');
    await q.locator(`${SHEET} .ghost`).waitFor();
    assert.match(await q.locator(`${SHEET} .ghost-note`).textContent(), /No invite links yet\./, 'no invites: ghosts with the rule');
    await tab(q, 'audit');
    await q.waitForFunction(() => !!document.querySelector('dialog.st-sheet .audit-row, dialog.st-sheet .ghost'));
    if (await q.locator(`${SHEET} .audit-row`).count() === 0) assert.match(await q.locator(`${SHEET} .ghost-note`).textContent(), /Nothing logged yet\./, 'no log: ghosts with the rule');
    await tab(q, 'bans');
    await q.locator(`${SHEET} .ghost`).waitFor();
    assert.equal(await q.locator(`${SHEET} .ghost-list[aria-hidden="true"]`).count(), 1);
    assert.deepEqual(env.errors, [], 'no page errors');
    console.log('w9 lists passed');
  }

  else if (surface === 'danger') {
    const w = await world();
    const p = await open(w.me);
    const spare = (await call('POST', '/api/guilds', { token: w.me.token, body: { name: 'Spare room' } })).body;
    await p.reload(); await p.waitForSelector('.app .main-head');
    await p.click('.gicon[title="Spare room"]');
    await p.waitForFunction(() => document.querySelector('.guild-name')?.textContent.includes('Spare room'));
    await guildMenu(p, 'Space settings');
    await tab(p, 'delete-space');
    const go = p.locator(`${SHEET} .st-danger .btn-danger`);
    assert.ok(await go.isDisabled(), 'delete waits for the name');
    await p.fill('#mod-typed', 'Spare');
    assert.ok(await go.isDisabled(), 'a partial name is not enough');
    await p.fill('#mod-typed', 'spare room');
    assert.ok(await go.isDisabled(), 'the name must match exactly');
    await p.fill('#mod-typed', 'Spare room');
    assert.ok(await go.isEnabled(), 'the exact name opens it');
    assert.equal(await css(p, `${SHEET} .st-danger`, 'background-color'), 'rgba(0, 0, 0, 0)', 'the danger zone is ruled, not filled');
    await go.click();
    await p.waitForSelector(SHEET, { state: 'detached' });
    assert.equal((await call('GET', `/api/guilds/${spare.id}`, { token: w.me.token })).status, 404, 'the space is gone on the server');
    // not the owner: leave instead
    const a = await open(w.ana);
    await guildMenu(a, 'Space settings');
    assert.equal((await sections(a)).at(-1), 'leave-space');
    assert.equal(await a.locator(`${SHEET} .st-tab[data-section="delete-space"]`).count(), 0);
    await tab(a, 'leave-space');
    await a.click(`${SHEET} .st-danger .btn-danger`);
    await a.waitForSelector(SHEET, { state: 'detached' });
    const members = (await call('GET', `/api/guilds/${w.g.id}/members`, { token: w.me.token })).body;
    assert.ok(!(members.members || members).some((m) => m.user.id === w.ana.user.id), 'leaving reached the server');
    // the channel sheet's danger zone
    await p.reload(); await p.waitForSelector('.app .main-head');
    await p.waitForSelector(`.chan-item[data-channel-id="${w.ch.id}"]`);
    await chanMenu(p, w.ch.id, 'Edit channel');
    assert.equal((await sections(p)).at(-1), 'delete-channel');
    await tab(p, 'delete-channel');
    await p.fill('#mod-typed', 'book-talk');
    await p.click(`${SHEET} .st-danger .btn-danger`);
    await p.waitForSelector(SHEET, { state: 'detached' });
    await p.waitForSelector(`.chan-item[data-channel-id="${w.ch.id}"]`, { state: 'detached' });
    const left = (await call('GET', `/api/guilds/${w.g.id}/channels`, { token: w.me.token })).body;
    assert.ok(!left.some((c) => c.id === w.ch.id), 'the channel is gone on the server');
    assert.deepEqual(env.errors.filter((e) => !/http 404/.test(e)), [], 'no page errors');
    console.log('w9 danger passed');
  }

  else if (surface === 'channel') {
    const w = await world();
    const p = await open(w.me);
    await p.waitForSelector(`.chan-item[data-channel-id="${w.ch.id}"]`);
    await chanMenu(p, w.ch.id, 'Edit channel');
    assert.equal(await p.locator(SHEET).getAttribute('data-scope'), 'channel');
    assert.equal((await p.locator(`${SHEET} .st-who-name`).textContent()).trim(), 'book-talk', 'the header names the channel');
    assert.deepEqual(await sections(p), ['overview', 'permissions', 'delete-channel']);
    assert.equal(await current(p), 'overview');
    const slow = p.locator(`${SHEET} .cs-range`);
    assert.equal(await slow.getAttribute('aria-valuetext'), '30 seconds', 'slowmode is a scale that reads its value');
    assert.equal((await p.locator(`${SHEET} .cs-slow-val`).textContent()).trim(), '30 seconds');
    await slow.focus(); await p.keyboard.press('ArrowRight');
    assert.equal(await slow.getAttribute('aria-valuetext'), '1 minute', 'one step is the next allowed wait');
    assert.match(await p.locator(`${SHEET} .st-count`).textContent(), /^35\/1024$/, 'the topic has a counter');
    await p.locator(`${SHEET} textarea.st-input`).fill('This month: Klara and the Sun.');
    await p.selectOption(`${SHEET} select.st-input`, '');
    assert.equal(await p.locator(`${SHEET} .st-field.is-changed`).count(), 3, 'topic, slowmode and category are marked');
    await p.click(`${SHEET} .st-save`);
    await p.locator(`${SHEET} .st-savebar`).waitFor({ state: 'hidden' });
    await closeSheet(p);
    await p.reload(); await p.waitForSelector('.app .main-head');
    await p.click(`.chan-item[data-channel-id="${w.ch.id}"] .chan`);
    await p.waitForSelector('.cs-topic');
    assert.equal((await p.locator('.cs-topic').textContent()).trim(), 'This month: Klara and the Sun.', 'the topic reached the server');
    await chanMenu(p, w.ch.id, 'Edit channel');
    assert.equal(await p.locator(`${SHEET} .cs-range`).getAttribute('aria-valuetext'), '1 minute', 'slowmode reached the server');
    assert.equal(await p.locator(`${SHEET} select.st-input`).inputValue(), '', 'so did the category');
    await closeSheet(p);
    // permissions
    await chanMenu(p, w.ch.id, 'Permissions');
    assert.equal(await current(p), 'permissions');
    assert.match(await p.locator(`${SHEET} .ow-privacy-text`).textContent(), /^Private\./);
    assert.equal(await css(p, `${SHEET} .ow-choice.ow-inherit`, 'border-top-style'), 'dashed', 'inherit is a dashed slot');
    assert.equal(await css(p, `${SHEET} .ow-choice.ow-allow`, 'border-top-style'), 'solid');
    assert.ok(await p.locator(`${SHEET} .ow-perm[data-perm="view_channel"] .ow-deny input`).isChecked(), 'everyone is denied the view');
    assert.equal(await p.locator(`${SHEET} .ow-perm[data-perm="view_channel"] .ow-seg input`).count(), 3, 'one control of three choices');
    assert.deepEqual(await texts(p, `${SHEET} .ow-target-name`), ['@everyone', 'Stewards']);
    // stewards may no longer write: deny send, then anandi's message is refused
    await p.click(`${SHEET} .ow-target[data-target="${w.stew.id}"]`);
    await p.locator(`${SHEET} .ow-perm[data-perm="send_messages"] .ow-deny`).click();
    await p.waitForFunction(() => document.querySelector('dialog.st-sheet .ow-perm[data-perm="send_messages"] .ow-deny input')?.checked);
    await p.waitForTimeout(400);
    assert.equal((await call('POST', `/api/channels/${w.ch.id}/messages`, { token: w.ana.token, body: { content: 'hello' } })).status, 403, 'the deny reached the server');
    // add a role
    await p.selectOption(`${SHEET} .ow-select`, w.readers.id);
    await p.locator(`${SHEET} .ow-target[data-target="${w.readers.id}"]`).waitFor();
    assert.equal(await p.locator(`${SHEET} .ow-target.on`).getAttribute('data-target'), w.readers.id, 'an added role is selected');
    // make public
    await p.click(`${SHEET} .ow-privacy-act`);
    await p.waitForFunction(() => /^Public\./.test(document.querySelector('dialog.st-sheet .ow-privacy-text')?.textContent || ''));
    assert.equal((await call('POST', `/api/channels/${w.ch.id}/messages`, { token: w.cyd.token, body: { content: 'can I see this?' } })).status < 300, true, 'public reached the server: a plain member can write');
    assert.deepEqual(env.errors, [], 'no page errors');
    console.log('w9 channel passed');
  }

  else if (surface === 'themes') {
    const w = await world();
    for (const theme of ['lamplight', 'dusk', 'light']) {
      const p = await open(w.me, DESKTOP, theme);
      await guildMenu(p, 'Space settings');
      await p.locator(`${SHEET} textarea.st-input`).fill('changed for the contrast check');
      const measure = (sel, bgSel) => p.evaluate(([sel, bgSel]) => {
        const el = document.querySelector(sel);
        let bgEl = document.querySelector(bgSel);
        let bg = getComputedStyle(bgEl).backgroundColor;
        while (bg === 'rgba(0, 0, 0, 0)' && bgEl.parentElement) { bgEl = bgEl.parentElement; bg = getComputedStyle(bgEl).backgroundColor; }
        return [getComputedStyle(el).color, bg];
      }, [sel, bgSel]);
      const pairs = [
        ['dialog.st-sheet .st-title', 'dialog.st-sheet .st-pane', 4.5], ['dialog.st-sheet .st-lede', 'dialog.st-sheet .st-pane', 4.5],
        ['dialog.st-sheet .st-tab:not([aria-current])', 'dialog.st-sheet .st-nav', 4.5], ['dialog.st-sheet .st-who-name', 'dialog.st-sheet .st-nav', 4.5],
        ['dialog.st-sheet .st-group-label', 'dialog.st-sheet .st-nav', 3], ['dialog.st-sheet .st-kicker', 'dialog.st-sheet .st-nav', 3],
        ['dialog.st-sheet .st-label', 'dialog.st-sheet .st-pane', 3], ['dialog.st-sheet .st-input', 'dialog.st-sheet .st-pane', 4.5],
        ['dialog.st-sheet .st-unsaved', 'dialog.st-sheet .st-unsaved', 4.5], ['dialog.st-sheet .gp-desc', 'dialog.st-sheet .gp-preview', 4.5],
        ['dialog.st-sheet .st-tab.danger', 'dialog.st-sheet .st-nav', 3],
      ];
      for (const [sel, bgSel, min] of pairs) {
        const [fg, bg] = await measure(sel, bgSel);
        const c = contrast(fg, bg);
        assert.ok(c >= min, `${theme}: ${sel} contrast ${c.toFixed(2)} < ${min} (${fg} on ${bg})`);
      }
      await p.locator(`${SHEET} .st-savebar .st-word`).click();
      await tab(p, 'roles');
      const [fg, bg] = await measure('dialog.st-sheet .mod-role-n', 'dialog.st-sheet .st-pane');
      assert.ok(contrast(fg, bg) >= 3, `${theme}: role meta contrast ${contrast(fg, bg).toFixed(2)}`);
      await p.context().close();
    }
    // no colours outside the theme tokens in the settings rules
    const COLOR = /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|(?<![\w-])(white|black)(?![\w-])/i;
    assert.ok(COLOR.test('a { color: #fff }') && COLOR.test('b { color: black }') && !COLOR.test('c { white-space: nowrap }'), 'colour matcher self-test');
    const style = fs.readFileSync('client/style.css', 'utf8');
    const at = style.indexOf('/* ---------- settings sheets (client/settings.js)');
    assert.ok(at > 0, 'the sheet rules are marked in style.css');
    const sources = [['style.css (sheets)', style.slice(at)]];
    for (const f of ['guildsettings', 'moderation', 'invites2', 'audit', 'overwrites']) sources.push([f + '.css', fs.readFileSync(`client/features/${f}.css`, 'utf8')]);
    for (const f of ['bans', 'channelsettings']) {
      const src = fs.readFileSync(`client/features/${f}.css`, 'utf8');
      const mark = f === 'bans' ? '/* the Bans section' : '/* the Overview section';
      assert.ok(src.includes(mark), f + '.css marks its settings rules');
      sources.push([f + '.css (section)', src.slice(src.indexOf(mark))]);
    }
    for (const [name, src] of sources) {
      const bad = src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => COLOR.test(l.replace(/var\(--[\w-]+\)/g, '')));
      assert.deepEqual(bad, [], `${name} names colours outside the tokens`);
    }
    // reduced motion
    const ctx = await env.page(DESKTOP, { token: w.me.token });
    await ctx.emulateMedia({ reducedMotion: 'reduce' });
    await ctx.reload(); await ctx.waitForSelector('.app .main-head');
    await guildMenu(ctx, 'Space settings');
    await ctx.locator(`${SHEET} textarea.st-input`).fill('motion check');
    assert.equal(await css(ctx, `${SHEET} .st-savebar`, 'animation-name'), 'none', 'the save bar does not slide under reduced motion');
    assert.equal(await css(ctx, `${SHEET} .st-tab`, 'transition-duration'), '0s', 'and nothing eases');
    assert.deepEqual(env.errors, [], 'no page errors');
    console.log('w9 themes passed');
  }

  else if (surface === 'phone') {
    const w = await world();
    const p = await open(w.me, PHONE);
    await guildMenu(p, 'Space settings');
    const sheet = await box(p, SHEET);
    assert.ok(sheet.x <= 0.5 && Math.abs(sheet.w - PHONE.width) <= 1 && Math.abs(sheet.h - PHONE.height) <= 1, 'the sheet fills the phone: ' + JSON.stringify(sheet));
    assert.ok(await noHScroll(p), 'no sideways page scroll');
    assert.ok(await p.locator(`${SHEET} .st-close`).isVisible(), 'close stays reachable');
    for (const id of await sections(p)) {
      await p.locator(`${SHEET} .st-tab[data-section="${id}"]`).scrollIntoViewIfNeeded();
      await tab(p, id);
      assert.equal(await current(p), id, `${id} is reachable from the strip`);
      const t = await box(p, `${SHEET} .st-tab[data-section="${id}"]`);
      assert.ok(t.x >= -1 && t.right <= PHONE.width + 1, `${id}'s tab is on screen`);
      const b = await box(p, `${SHEET} .st-body`);
      assert.ok(b.right <= PHONE.width + 1, `${id}'s body fits`);
      assert.ok(await p.locator(SHEET).evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${id} does not scroll sideways`);
    }
    await tab(p, 'profile');
    await p.locator(`${SHEET} textarea.st-input`).fill('phone edit'); await settle(p);
    const bar = await box(p, `${SHEET} .st-savebar`);
    assert.ok(bar.bottom <= PHONE.height + 1 && bar.y > PHONE.height / 2, 'the save bar stays on screen at the bottom: ' + JSON.stringify(bar) + JSON.stringify(await box(p, SHEET)));
    await p.locator(`${SHEET} .st-savebar .st-word`).click();
    await closeSheet(p);
    // the channel sheet too
    await chanMenu(p, w.ch.id, 'Permissions');
    const cs = await box(p, SHEET);
    assert.ok(Math.abs(cs.w - PHONE.width) <= 1, 'the channel sheet fills the phone');
    assert.ok(await p.locator(SHEET).evaluate((el) => el.scrollWidth <= el.clientWidth + 1), 'permissions fit');
    const seg = await box(p, `${SHEET} .ow-perm .ow-seg`);
    assert.ok(seg.right <= PHONE.width - 8, 'the segmented control fits the width');
    for (const id of await sections(p)) { await tab(p, id); assert.equal(await current(p), id); }
    assert.ok(await noHScroll(p), 'no sideways page scroll');
    assert.deepEqual(env.errors, [], 'no page errors');
    console.log('w9 phone passed');
  }
} finally {
  await env.close();
}
