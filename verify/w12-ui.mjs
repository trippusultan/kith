// The old dialogs, the channel menu and the webhook panel in the settings-sheet language, one surface per run:
// node verify/w12-ui.mjs <dialogs|menu|webhooks>
// Each surface checks the look (measured from computed styles) and that the thing still does its job.
import { start, assert, DESKTOP, settle } from './w5-browser.mjs';

const surface = process.argv[2];
const SURFACES = ['dialogs', 'menu', 'webhooks'];
assert.ok(SURFACES.includes(surface), 'usage: node verify/w12-ui.mjs <' + SURFACES.join('|') + '>');

const env = await start();
const { call } = env;
const reg = async (username) => (await call('POST', '/api/auth/register', { body: { username, password: 'w12password1' } })).body;
const DLG = 'dialog.dlg[open]';
const texts = (p, sel) => p.locator(sel).evaluateAll((els) => els.map((el) => el.textContent.trim()));

// What the sheet look is, measured: a kicker and tile in the head, ruled (underline-only) fields under mono labels, a word for Cancel.
const look = (p) => p.locator(DLG).evaluate((dlg) => {
  const field = dlg.querySelector('.field input:not([type=radio]):not([type=checkbox])');
  const label = dlg.querySelector('.field > span:first-child');
  const fs = field && getComputedStyle(field);
  const ruled = !!field && fs.borderTopWidth === '0px' && fs.borderLeftWidth === '0px' && /inset/.test(getComputedStyle(field.closest('.field-affix') || field).boxShadow);
  return {
    sheet: dlg.classList.contains('dlg-sheet'),
    kicker: dlg.querySelector('.dlg-head .st-kicker')?.textContent || null,
    title: dlg.querySelector('h2')?.textContent || null,
    tile: !!dlg.querySelector('.dlg-head .st-tile'),
    ruled,
    monoLabel: !!label && /mono|Cascadia|Consolas|Menlo/i.test(getComputedStyle(label).fontFamily),
    wordCancel: !!dlg.querySelector('.dlg-actions .st-word'),
  };
});
const sheetLook = async (p, kicker, title) => {
  await p.waitForSelector(DLG);
  await settle(p);
  const l = await look(p);
  assert.deepEqual(l, { sheet: true, kicker, title, tile: true, ruled: true, monoLabel: true, wordCancel: true }, `${title} in the sheet look`);
  return l;
};

try {
  const mira = await reg('mira');
  const ana = await reg('anandi');
  const bo = await reg('bo_lindqvist');
  const g = (await call('POST', '/api/guilds', { token: mira.token, body: { name: 'Northside Book Club' } })).body;
  const inv = (await call('POST', `/api/guilds/${g.id}/invites`, { token: mira.token, body: {} })).body;
  for (const u of [ana, bo]) await call('POST', `/api/invites/${inv.code}`, { token: u.token });
  const assets = (await call('POST', `/api/guilds/${g.id}/channels`, { token: mira.token, body: { name: '3d-assets' } })).body;
  const p = await env.page(DESKTOP, { token: mira.token });
  await p.waitForSelector('.app .main-head');

  if (surface === 'dialogs') {
    // control: a dialog left in the plain look fails the same measurement, so the check can tell them apart
    await p.click('.me button[aria-label="Account menu"]');
    await p.locator('.menu .menu-item', { hasText: 'Account settings' }).click();
    await p.waitForSelector(DLG);
    const plain = await look(p);
    assert.equal(plain.sheet, false); assert.equal(plain.ruled, false, 'control: a boxed field does not read as ruled'); assert.equal(plain.monoLabel, false);
    await p.keyboard.press('Escape'); await settle(p);

    // Create a space: the tile draws the initials as they are typed; it makes the space
    await p.click('button[aria-label="Create a space"]');
    await sheetLook(p, 'new space', 'Create a space');
    await p.keyboard.type('Saturday Walkers');
    assert.equal((await p.locator(`${DLG} .dlg-head .st-tile`).textContent()).trim(), 'SW', 'the tile shows the new initials');
    assert.match(await p.locator(`${DLG} .dlg-preview`).textContent(), /#general/);
    await p.click(`${DLG} button[type=submit]`);
    await p.waitForSelector(DLG, { state: 'detached' });
    await p.waitForFunction(() => /Saturday Walkers/.test(document.querySelector('.side-head, .guild-head, .side')?.textContent || ''));

    // Join: a whole invite link is read down to its code, and it joins
    const other = (await call('POST', '/api/guilds', { token: ana.token, body: { name: 'Tea Club' } })).body;
    const code = (await call('POST', `/api/guilds/${other.id}/invites`, { token: ana.token, body: {} })).body.code;
    await p.click('button[aria-label="Join with invite code"]');
    await sheetLook(p, 'invite', 'Join with invite code');
    await p.keyboard.type(`https://kith.web.app/#invite=${code}`);
    assert.equal((await p.locator(`${DLG} .dlg-preview b`).textContent()).trim(), code, 'the code is read from the link');
    await p.click(`${DLG} button[type=submit]`);
    await p.waitForSelector(DLG, { state: 'detached' });
    await p.waitForFunction(() => /Tea Club/.test(document.querySelector('.side')?.textContent || ''));

    // Create a channel: # inside the rule, the name as the server will store it, the type as a segmented strip
    await p.locator('.rail button', { hasText: 'NB' }).first().click();
    await p.waitForFunction(() => /Northside/.test(document.querySelector('.side')?.textContent || ''));
    await p.click('button[aria-label="Create channel"]');
    await sheetLook(p, 'new channel · Northside Book Club', 'Create a channel');
    assert.equal(await p.locator(`${DLG} .field-affix .affix`).textContent(), '#');
    await p.keyboard.type('Book Notes');
    assert.equal((await p.locator(`${DLG} .dlg-preview b`).textContent()).trim(), '#book-notes');
    const types = await texts(p, `${DLG} .choice-segments .choice-label`);
    assert.ok(types.includes('Text') && types.includes('Voice'), `types offered as segments (${types})`);
    await p.locator(`${DLG} .choice-opt`, { hasText: 'Voice' }).click();
    assert.equal((await p.locator(`${DLG} .dlg-preview b`).textContent()).trim(), 'book-notes', 'a voice room has no #');
    assert.equal(await p.locator(`${DLG} .field-affix .affix`).textContent(), '');
    await p.locator(`${DLG} .choice-opt`, { hasText: /^Text$/ }).click();
    await p.click(`${DLG} button[type=submit]`);
    await p.waitForSelector(DLG, { state: 'detached' });
    await p.waitForFunction(() => document.querySelector('.chan-title')?.textContent === 'book-notes');

    // New message: people you can write to, as rows; a press opens the conversation
    await p.click('.view-btn[data-view="@me"]');
    await p.waitForSelector('.dm-head');
    await p.locator('button[aria-label="New message"]').first().click();
    await sheetLook(p, 'direct message', 'New message');
    assert.equal(await p.locator(`${DLG} .field-affix .affix`).textContent(), '@');
    assert.deepEqual((await texts(p, `${DLG} .dm-pick-name`)).sort(), ['anandi', 'bo_lindqvist']);
    await p.keyboard.type('bo');
    assert.deepEqual(await texts(p, `${DLG} .dm-pick-name`), ['bo_lindqvist'], 'typing narrows the rows');
    await p.locator(`${DLG} .dm-pick-row`).first().click();
    await p.waitForSelector(DLG, { state: 'detached' });
    await p.waitForFunction(() => /bo_lindqvist/.test(document.querySelector('.chan-title')?.textContent || ''));

    // New group: a ruled list with drawn checks and a running count; it makes the group
    await p.locator('button[aria-label="New group"]').first().click();
    await sheetLook(p, 'group message', 'New group');
    assert.equal((await p.locator(`${DLG} .grp-count`).textContent()).trim(), '0 of 9 selected');
    const box = await p.locator(`${DLG} .grp-row input[type=checkbox]`).first().evaluate((el) => ({ app: getComputedStyle(el).appearance, w: el.getBoundingClientRect().width }));
    assert.deepEqual(box, { app: 'none', w: 18 }, 'a drawn check, not the platform box');
    await p.check(`#grp-pick-${ana.user.id}`);
    await p.check(`#grp-pick-${bo.user.id}`);
    assert.equal((await p.locator(`${DLG} .grp-count`).textContent()).trim(), '2 of 9 selected');
    await p.fill(`${DLG} input[name=name]`, 'saturday walkers');
    await p.click(`${DLG} button[type=submit]`);
    await p.waitForSelector(DLG, { state: 'detached' });
    await p.waitForFunction(() => document.querySelector('.chan-title')?.textContent === 'saturday walkers');
  }

  if (surface === 'menu') {
    const item = p.locator('.chan-item', { hasText: '3d-assets' });
    const read = () => p.locator('.menu').evaluate((m) => ({
      title: m.querySelector('.menu-title')?.textContent,
      heads: [...m.querySelectorAll('.menu-head')].map((x) => getComputedStyle(x).textTransform === 'lowercase' ? x.textContent.toLowerCase() : x.textContent),
      rows: [...m.querySelectorAll('.menu-item')].map((b) => ({ text: b.textContent.trim(), icon: !!b.querySelector('svg.icon path[d]:not([d=""])') })),
    }));
    // by right-click and by the row's options button: the same titled, sectioned, iconed menu
    for (const how of ['context', 'button']) {
      if (how === 'context') await item.click({ button: 'right' });
      else { await item.hover(); await p.click(`.chan-item[data-channel-id="${assets.id}"] .chan-more`); }
      await p.waitForSelector('.menu');
      const m = await read();
      assert.equal(m.title, '#3d-assets', 'titled with the channel');
      assert.deepEqual(m.heads, ['channel', 'arrange', 'you'], `section heads (${how})`);
      assert.ok(m.rows.every((r) => r.icon), 'every row has an icon: ' + m.rows.filter((r) => !r.icon).map((r) => r.text));
      assert.equal(m.rows[m.rows.length - 1].text, 'Delete', 'Delete is last');
      assert.equal(m.rows.filter((r) => r.text === 'Delete').length, 1);
      assert.ok(!m.rows.some((r) => /…$/.test(r.text)), 'no trailing ellipses');
      const order = m.rows.map((r) => r.text);
      assert.ok(order.indexOf('Edit channel') < order.indexOf('Move up') && order.indexOf('Move up') < order.indexOf('Mute') && order.indexOf('Move up') > 0, `channel, then arrange, then you (${order})`);
      console.log(how, '->', order.join(' | '));
      await p.keyboard.press('Escape'); await settle(p);
    }
    // the rows still act: rename through the menu
    await item.click({ button: 'right' });
    await p.locator('.menu .menu-item', { hasText: /^Rename$/ }).click();
    await p.waitForSelector(DLG);
    await p.fill(`${DLG} input[name=name]`, 'assets-3d');
    await p.click(`${DLG} button[type=submit]`);
    await p.waitForFunction(() => [...document.querySelectorAll('.chan-item')].some((li) => li.textContent.includes('assets-3d')));
    await p.locator('.chan-item', { hasText: 'assets-3d' }).click({ button: 'right' });
    assert.equal(await p.locator('.menu .menu-title').textContent(), '#assets-3d', 'the title follows the rename');
  }

  if (surface === 'webhooks') {
    await p.locator('.chan-item', { hasText: '3d-assets' }).click({ button: 'right' });
    await p.locator('.menu .menu-item', { hasText: 'Integrations' }).click();
    await p.waitForSelector('#hook-new-name');
    const field = await p.locator('#hook-new-name').evaluate((el) => {
      const s = getComputedStyle(el);
      return { border: s.borderTopWidth, ruled: /inset/.test(s.boxShadow), label: getComputedStyle(el.closest('label').querySelector('.st-label')).fontFamily };
    });
    assert.equal(field.border, '0px'); assert.ok(field.ruled, 'the name is a ruled line'); assert.match(field.label, /mono|Cascadia|Consolas|Menlo/i, 'under a mono label');
    assert.equal((await p.locator('.hook-empty').textContent()).trim(), 'No webhooks in this channel yet.');
    await p.fill('#hook-new-name', 'mosques');
    await p.click('.hook-create button[type=submit]');
    await p.waitForSelector('.hook-secret');
    assert.equal((await p.locator('.hook-secret .st-unsaved').textContent()).trim(), 'shown once');
    assert.match(await p.locator('.hook-url').inputValue(), /^https?:\/\/.+\/api\/webhooks\/[^/]+\/[^/]+/, 'the one-time URL');
    assert.equal(await p.locator('.hook-secret .btn').count(), 0, 'no boxed buttons in the URL box');
    const row = p.locator('.hook-list .st-row').first();
    assert.equal((await row.locator('.st-row-title').textContent()).trim(), 'mosques');
    assert.match(await row.locator('.st-row-meta').textContent(), /^by mira · /);
    assert.deepEqual(await texts(p, '.hook-list .st-row .st-word'), ['rename', 'move', 'delete'], 'word actions');
    assert.equal(await p.locator('.hook-list .btn').count(), 0, 'no wall of boxed buttons');
    assert.equal((await p.locator('.hook-sub').textContent()).trim(), '1 webhook');
    // dismiss, rename (a sheet-look dialog) and delete still work
    await p.click('.hook-dismiss');
    await p.waitForSelector('.hook-secret', { state: 'detached' });
    await p.click('.hook-list button[aria-label="Rename mosques"]');
    await p.waitForSelector(`${DLG}.dlg-sheet`);
    await p.fill(`${DLG} input[name=name]`, 'mosque-bot');
    await p.click(`${DLG} button[type=submit]`);
    await p.waitForFunction(() => document.querySelector('.hook-list .st-row-title')?.textContent === 'mosque-bot');
    await p.click('.hook-list button[aria-label="Delete mosque-bot"]');
    await p.waitForSelector(DLG);
    await p.click(`${DLG} button[type=submit]`);
    await p.waitForSelector('.hook-empty');
    assert.equal((await p.locator('.hook-sub').textContent()).trim(), '0 webhooks');
  }

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log(`w12 ${surface} passed`);
} finally {
  await env.close();
}
