// Browser checks: direct messages and friends, one surface per run:
// node verify/w8-people.mjs <side|emptylist|page|start|group|friends|themes|phone>
import fs from 'node:fs';
import { start, assert, box, noHScroll, settle, PHONE, DESKTOP } from './w5-browser.mjs';

const surface = process.argv[2];
const SURFACES = ['side', 'emptylist', 'page', 'start', 'group', 'friends', 'themes', 'phone'];
assert.ok(SURFACES.includes(surface), 'usage: node verify/w8-people.mjs <' + SURFACES.join('|') + '>');

const env = await start();
const { call } = env;
const R = '/api/users/@me/relationships';
const css = (p, sel, prop) => p.locator(sel).first().evaluate((el, prop) => getComputedStyle(el).getPropertyValue(prop).trim(), prop);
const token = (p, name) => p.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
const rgb = (hex) => `rgb(${hex.match(/\w\w/g).map((x) => parseInt(x, 16)).join(', ')})`;
const reg = async (username) => (await call('POST', '/api/auth/register', { body: { username, password: 'w8password1' } })).body;
const lum = (c) => {
  const [r, g, b] = c.match(/[\d.]+/g).slice(0, 3).map((v) => { const x = Number(v) / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
const texts = (p, sel) => p.locator(sel).evaluateAll((els) => els.map((el) => el.textContent.trim()));

const open = async (u, viewport = DESKTOP, theme) => {
  const p = await env.page(viewport, { token: u.token });
  if (theme) { await p.evaluate((t) => localStorage.setItem('parley.appearance', JSON.stringify({ theme: t })), theme); await p.reload(); }
  await p.waitForSelector('.app .main-head');
  return p;
};
const dmView = async (p) => {
  if (await p.locator('.nav-toggle').isVisible()) { await p.click('.nav-toggle'); await settle(p); }
  await p.click('.view-btn[data-view="@me"]');
  await p.waitForSelector('.dm-head');
  await settle(p);
};
const confirmDlg = async (p) => { await p.waitForSelector('dialog.dlg[open]'); await p.click('dialog.dlg[open] button[type=submit]'); await p.waitForSelector('dialog.dlg[open]', { state: 'detached' }); };

// mira shares a space with anandi, bo and cyd; anandi and bo are friends; devraj asked mira; mira asked cyd.
// Conversations: anandi (3 messages), bo (1), the group "thursday club" (1), and a new one with cyd (most recent, empty).
async function world() {
  const me = await reg('mira');
  // one after another: ids follow creation order, and a group lists its people in id order, which the checks read
  const people = [];
  for (const n of ['anandi', 'bo_lindqvist', 'cyd', 'devraj']) people.push(await reg(n));
  const [ana, bo, cyd, dev] = people;
  const g = (await call('POST', '/api/guilds', { token: me.token, body: { name: 'Northside Readers' } })).body;
  const inv = (await call('POST', `/api/guilds/${g.id}/invites`, { token: me.token })).body;
  for (const u of [ana, bo, cyd]) await call('POST', `/api/invites/${inv.code}`, { token: u.token });
  for (const u of [ana, bo]) {
    await call('POST', R, { token: me.token, body: { username: u.user.username } });
    await call('PUT', `${R}/${me.user.id}`, { token: u.token, body: { type: 'friend' } });
  }
  await call('POST', R, { token: dev.token, body: { username: 'mira' } });
  await call('POST', R, { token: me.token, body: { username: 'cyd' } });
  const dm1 = (await call('POST', '/api/dms', { token: me.token, body: { user_id: ana.user.id } })).body;
  for (const [t, c] of [[me, 'are you coming thursday?'], [ana, 'yes, I finished the book last night'], [ana, 'the ending, though']]) await call('POST', `/api/channels/${dm1.id}/messages`, { token: t.token, body: { content: c } });
  const dm2 = (await call('POST', '/api/dms', { token: me.token, body: { user_id: bo.user.id } })).body;
  await call('POST', `/api/channels/${dm2.id}/messages`, { token: bo.token, body: { content: 'sent you the reading list' } });
  const grp = (await call('POST', '/api/dms', { token: me.token, body: { user_ids: [ana.user.id, bo.user.id], name: 'thursday club' } })).body;
  await call('POST', `/api/channels/${grp.id}/messages`, { token: ana.token, body: { content: 'who brings tea' } });
  const fresh = (await call('POST', '/api/dms', { token: me.token, body: { user_id: cyd.user.id } })).body;
  return { me, ana, bo, cyd, dev, g, dm1, dm2, grp, fresh };
}
const row = (id) => `.dm-item[data-channel-id="${id}"]`;

try {
  if (surface === 'side') {
    const w = await world();
    const anaPage = await open(w.ana); // anandi comes online
    const p = await open(w.me);
    await dmView(p);
    const makers = p.locator('.dm-head .dm-new');
    assert.deepEqual(await makers.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label'))), ['New message', 'New group']);
    assert.equal(await css(p, '.dm-new', 'border-top-style'), 'dashed', 'making a conversation is a dashed slot');
    const [a, b] = await makers.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
    assert.equal(a, b, 'the two sit side by side');
    assert.equal((await p.locator('.fr-open .fr-count').textContent()).trim(), '1 new', 'pending requests are counted');
    assert.equal(await css(p, '.fr-open .fr-count', 'background-color'), rgb(await token(p, '--accent')), 'and marked with the highlighter');
    assert.match(await p.locator('.fr-open').getAttribute('aria-label'), /1 pending request/);
    // a person: face with presence; anandi is connected, cyd is not
    await p.waitForFunction((sel) => document.querySelector(sel + ' .dm-pres')?.classList.contains('dot-online'), row(w.dm1.id), { timeout: 8000 });
    assert.ok(await p.locator(row(w.fresh.id) + ' .dm-pres.dot-offline').count() === 1, 'an absent person reads offline');
    // a group: two of its people overlapping, its size beside it
    assert.equal(await p.locator(row(w.grp.id) + ' .dm-pair .dm-av').count(), 2, 'a group shows two overlapping faces');
    assert.equal(await p.locator(row(w.grp.id) + ' .dm-group-ic').count(), 0, 'no generic group icon');
    assert.equal(await css(p, row(w.grp.id) + ' .dm-pair .dm-av', 'font-size'), '0px', 'the small overlapping faces carry no clipped initials');
    assert.equal((await p.locator(row(w.grp.id) + ' .dm-n').textContent()).trim(), '3');
    assert.equal((await texts(p, '.dm-list .chan-name'))[0], 'cyd', 'the newest conversation leads');
    await p.click(row(w.dm1.id));
    await p.waitForSelector(row(w.dm1.id) + '.active');
    assert.equal(await p.locator(row(w.dm1.id)).getAttribute('aria-current'), 'page', 'the open row is marked');
    await p.click('.dm-new[aria-label="New message"]');
    await p.waitForSelector('dialog.dlg[open]');
    assert.match(await p.locator('dialog.dlg[open]').textContent(), /New message/);
    await p.keyboard.press('Escape');
    await anaPage.context().close();
  }

  if (surface === 'emptylist') {
    const p = await open(await reg('w8_alone'));
    await dmView(p);
    assert.equal(await p.locator('.dm-list').count(), 0, 'no list when there is nothing');
    assert.equal(await p.locator('.dm-ghost .ghost-list').getAttribute('aria-hidden'), 'true', 'the ghosts are hidden from assistive tech');
    assert.equal(await p.locator('.dm-ghost .ghost-row').count(), 3);
    assert.ok(await p.locator('.dm-ghost .ghost-note').isVisible());
    assert.match(await p.locator('.dm-ghost .ghost-note').textContent(), /share a space with or have added as a friend/, 'the caption states the rule');
    assert.ok(Number(await css(p, '.dm-ghost .ghost-row', 'opacity')) < 0.7, 'ghosts are faint');
  }

  if (surface === 'page') {
    // alone: your voice, and two ways to find someone
    const lone = await open(await reg('w8_page'));
    await dmView(lone);
    assert.equal(await lone.locator('.empty').count(), 0, 'not the generic empty box');
    const art = lone.locator('.dm-page .welcome-art');
    assert.equal(await art.getAttribute('role'), 'img'); assert.ok((await art.getAttribute('aria-label')).length > 20);
    assert.equal(await art.getAttribute('data-mode'), 'alone');
    assert.deepEqual(await texts(lone, '.dm-page .welcome-kicker span'), ['0 conversations', '0 friends']);
    assert.equal(await lone.locator('.dm-page').getAttribute('aria-labelledby'), 'dm-page-title');
    assert.deepEqual(await lone.locator('.dm-page .way').evaluateAll((els) => els.map((el) => el.dataset.way)), ['message', 'friend']);
    await lone.click('.dm-page .way[data-way="friend"]');
    await lone.waitForSelector('.panel .fr-add');
    assert.equal(await lone.locator('#fr-tab-all').getAttribute('aria-selected'), 'true', 'add a friend opens Friends');
    assert.equal(await lone.evaluate(() => document.activeElement?.id), 'fr-add-input', 'ready to type a name');
    await lone.click('.dm-page .way[data-way="message"]');
    await lone.waitForSelector('dialog.dlg[open]');
    assert.match(await lone.locator('dialog.dlg[open]').textContent(), /New message/, 'new message opens its dialog');
    await lone.keyboard.press('Escape');

    // with conversations: the pair, real counts, and the latest conversation first
    const w = await world();
    const p = await open(w.me);
    await dmView(p);
    assert.equal(await p.locator('.dm-page .welcome-art').getAttribute('data-mode'), 'pair');
    assert.deepEqual(await texts(p, '.dm-page .welcome-art .wa-initials'), ['MI', 'CY'], 'you and the person you spoke to last');
    assert.deepEqual(await texts(p, '.dm-page .welcome-kicker span'), ['4 conversations', '2 friends', '1 request']);
    const ways = await p.locator('.dm-page .way').evaluateAll((els) => els.map((el) => [el.dataset.way, el.querySelector('.way-title').textContent]));
    assert.deepEqual(ways, [['resume', 'Continue with cyd'], ['requests', '1 friend request waiting'], ['message', 'New message']]);
    assert.ok(await p.locator('.dm-page .way').nth(2).evaluate((el) => el.getBoundingClientRect().bottom <= document.querySelector('.composer').getBoundingClientRect().top), 'every way fits above the composer');
    await p.click('.dm-page .way[data-way="requests"]');
    await p.waitForSelector('.panel .fr-add');
    assert.equal(await p.locator('#fr-tab-pending').getAttribute('aria-selected'), 'true', 'requests open on the pending tab');
    await p.click('.panel-head button[aria-label="Close panel"]');
    await p.click('.dm-page .way[data-way="resume"]');
    await p.waitForFunction(() => document.querySelector('.main-head .chan-title')?.textContent === 'cyd');
  }

  if (surface === 'start') {
    const w = await world();
    const p = await open(w.me);
    await dmView(p);
    await p.click(row(w.dm1.id));
    await p.waitForSelector('.dm-start .dm-start-art');
    assert.equal(await p.locator('.dm-start-art').getAttribute('data-mode'), 'pair');
    assert.deepEqual(await texts(p, '.dm-start-art .wa-initials'), ['MI', 'AN'], 'the two of you');
    assert.equal(await p.locator('.dm-start h3').textContent(), 'anandi');
    assert.equal(await p.locator('.dm-start > p').first().textContent(), 'This is the start of your conversation with anandi.');
    assert.deepEqual(await texts(p, '.dm-common .dm-chip'), ['friends', 'Northside Readers'], 'common ground: friends and the shared space');
    assert.equal(await css(p, '.dm-chip.is-friend', 'background-color'), rgb(await token(p, '--accent')));
    assert.equal(await p.locator('.main-head .head-presence').getAttribute('data-status'), 'offline');
    assert.match(await p.locator('.main-head .head-presence').textContent(), /offline/);
    // anandi connects: the header follows
    const anaPage = await open(w.ana);
    await p.waitForFunction(() => document.querySelector('.main-head .head-presence')?.dataset.status === 'online', null, { timeout: 8000 });
    await anaPage.context().close();
    // a new conversation with someone you only share a space with
    await p.click(row(w.fresh.id));
    await p.waitForFunction(() => document.querySelector('.dm-start h3')?.textContent === 'cyd');
    assert.match(await p.locator('.dm-start > p').first().textContent(), /^Nothing said yet/);
    assert.deepEqual(await texts(p, '.dm-common .dm-chip'), ['Northside Readers'], 'a pending request is not friendship');
    // a group lists its people
    await p.click(row(w.grp.id));
    await p.waitForSelector('.dm-start.is-group');
    assert.equal(await p.locator('.dm-start.is-group .dm-stack .avatar').count(), 3);
    assert.equal(await p.locator('.dm-start.is-group > p').textContent(), 'The start of a conversation between you, anandi and bo_lindqvist.');
    assert.equal((await p.locator('.main-head .head-note').textContent()).trim(), '3 people');
  }

  if (surface === 'group') {
    const w = await world();
    const p = await open(w.me);
    await dmView(p);
    await p.click(row(w.grp.id));
    await p.waitForSelector('.grp-panel');
    assert.equal(await p.locator('.grp-member').count(), 3);
    assert.equal(await p.locator('.grp-member .tag-owner').count(), 1);
    assert.equal((await p.locator('.grp-n').textContent()).trim(), '3 of 10');
    assert.deepEqual((await p.locator('.grp-x').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))).sort(), ['Remove anandi', 'Remove bo_lindqvist']);
    assert.deepEqual(await texts(p, '.grp-actions .grp-act'), ['rename', 'add people', 'leave group']);
    assert.equal(await p.locator('.grp-panel .btn').count(), 0, 'no wall of boxed buttons');
    const leave = p.locator('.grp-act.danger');
    assert.equal(await leave.evaluate((el) => getComputedStyle(el).color), rgb(await token(p, '--rose')), 'leave is in the danger colour');
    assert.equal(await leave.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)', 'without a filled block');
    // the actions still work
    await p.click('.grp-act:text-is("rename")');
    await p.waitForSelector('dialog.dlg[open]');
    await p.fill('dialog.dlg[open] input[name=name]', 'tea club');
    await p.click('dialog.dlg[open] button[type=submit]');
    await p.waitForFunction(() => document.querySelector('.grp-head h3')?.textContent === 'tea club');
    await p.hover(`.grp-member[data-user-id="${w.bo.user.id}"]`);
    await p.click('.grp-x[aria-label="Remove bo_lindqvist"]');
    await confirmDlg(p);
    await p.waitForFunction(() => document.querySelectorAll('.grp-member').length === 2);
    await p.click('.grp-act:text-is("add people")');
    await p.waitForSelector('dialog.dlg[open] .grp-list');
    await p.check(`#grp-pick-${w.bo.user.id}`);
    await p.click('dialog.dlg[open] button[type=submit]');
    await p.waitForFunction(() => document.querySelectorAll('.grp-member').length === 3);
  }

  if (surface === 'friends') {
    const w = await world();
    const p = await open(w.me);
    await dmView(p);
    await p.click('.fr-open');
    await p.waitForSelector('.panel .fr-add');
    assert.equal(await p.locator('.fr-open').getAttribute('aria-expanded'), 'true', 'the entry shows the panel is open');
    assert.equal(await css(p, '.fr-input', 'border-top-width'), '0px', 'the add form is a ruled line, not a box');
    assert.equal((await p.locator('.fr-send').textContent()).trim(), 'Send request');
    const tally = await p.locator('.fr-tab').evaluateAll((els) => els.map((el) => [el.id.slice(7), el.querySelector('.fr-tab-n').textContent]));
    assert.deepEqual(tally, [['all', '2'], ['online', '0'], ['pending', '2'], ['blocked', '0']], 'tabs carry their counts');
    assert.equal(await css(p, '#fr-tab-pending .fr-tab-n', 'background-color'), rgb(await token(p, '--accent')), 'a request waiting on you is highlighted');
    assert.deepEqual(await texts(p, '.fr-sect'), ['offline2'], 'friends grouped by presence');
    assert.equal(await css(p, '.fr-sub', 'white-space'), 'nowrap', 'status lines never wrap');
    // quiet actions appear on hover
    const ana = `.fr-row[data-user-id="${w.ana.user.id}"]`;
    await p.mouse.move(5, 5);
    assert.equal(await p.locator(ana + ' .fr-act.quiet').first().isVisible(), false, 'remove and block wait for the row');
    await p.hover(ana);
    assert.ok(await p.locator(ana + ' .fr-act.quiet').first().isVisible(), 'and show on hover');
    // pending: grouped by direction, accept is marked and works
    await p.click('#fr-tab-pending');
    assert.deepEqual(await texts(p, '.fr-sect'), ['asking you1', 'you asked1']);
    assert.ok(await p.locator('.fr-act.mark[aria-label="Accept devraj"]').isVisible());
    await p.click('.fr-act[aria-label="Accept devraj"]');
    await p.waitForFunction(() => document.querySelector('#fr-tab-all .fr-tab-n')?.textContent === '3');
    await p.click('.fr-act[aria-label="Cancel cyd"]');
    await p.waitForFunction(() => document.querySelector('#fr-tab-pending .fr-tab-n')?.textContent === '0');
    assert.ok(await p.locator('.fr-empty[data-tab="pending"] .way-glyph').isVisible(), 'an empty tab has its drawing');
    // block and unblock
    await p.click('#fr-tab-all');
    const bo = `.fr-row[data-user-id="${w.bo.user.id}"]`;
    await p.hover(bo);
    await p.click('.fr-act[aria-label="Block bo_lindqvist"]');
    await confirmDlg(p);
    await p.waitForFunction(() => document.querySelector('#fr-tab-blocked .fr-tab-n')?.textContent === '1');
    await p.click('#fr-tab-blocked');
    await p.click('.fr-act[aria-label="Unblock bo_lindqvist"]');
    await p.waitForSelector('.fr-empty[data-tab="blocked"]');
    assert.match(await p.locator('.fr-empty[data-tab="blocked"] p').textContent(), /not blocked anyone/);
    // message from the list opens the conversation
    await p.click('#fr-tab-all');
    await p.click('.fr-act[aria-label="Message anandi"]');
    await p.waitForFunction(() => document.querySelector('.main-head .chan-title')?.textContent === 'anandi');
    // adding by name: errors show inline, success clears the line
    await p.click('.fr-open');
    await p.fill('#fr-add-input', 'nobody_here');
    await p.click('.fr-send');
    await p.waitForFunction(() => document.querySelector('.fr-msg.bad')?.textContent === 'No user with that name');
    env.errors.splice(env.errors.indexOf('http 404 /api/users/@me/relationships'), 1);
    // an empty Friends panel for someone new
    const lone = await open(await reg('w8_friendless'));
    await dmView(lone);
    await lone.click('.fr-open');
    await lone.waitForSelector('.fr-empty[data-tab="all"]');
    assert.ok(await lone.locator('.fr-empty[data-tab="all"] .way-glyph[data-glyph="none"]').isVisible());
    assert.match(await lone.locator('.fr-empty[data-tab="all"] p').textContent(), /common ground without a shared space/);
  }

  if (surface === 'themes') {
    const w = await world();
    const calm = await env.page(DESKTOP, { token: (await reg('w8_calm')).token });
    await calm.emulateMedia({ reducedMotion: 'reduce' });
    await calm.waitForSelector('.app .main-head');
    await dmView(calm);
    assert.equal(await css(calm, '.dm-page .wa-arm', 'animation-name'), 'none', 'no motion under reduced motion');
    assert.equal(await calm.locator('.composer-input').getAttribute('placeholder'), 'Pick a conversation to write in.');
    for (const theme of ['lamplight', 'dusk', 'light']) {
      const p = await open(w.me, DESKTOP, theme);
      await dmView(p);
      // each screen is measured while it is showing
      const check = async (pairs) => {
        for (const [sel, bg, min] of pairs) {
          const c = contrast(await css(p, sel, 'color'), bg);
          assert.ok(c >= min, `${theme}: ${sel} contrast ${c.toFixed(2)} < ${min}`);
        }
      };
      const page = await css(p, '.main', 'background-color');
      const ground = page === 'rgba(0, 0, 0, 0)' ? await css(p, 'body', 'background-color') : page;
      const side = await css(p, '.side', 'background-color');
      await check([
        ['.dm-page .welcome-title', ground, 7], ['.dm-page .way-desc', ground, 4.5], ['.dm-page .welcome-copy', ground, 4.5],
        ['.dm-item .chan-name', side, 4.5], ['.dm-new', side, 4.5],
      ]);
      await p.click(row(w.dm1.id)); await p.waitForSelector('.dm-common');
      await check([['.dm-chip:not(.is-friend)', ground, 4.5], ['.dm-chip.is-friend', await css(p, '.dm-chip.is-friend', 'background-color'), 4.5]]);
      await p.click('.fr-open'); await p.waitForSelector('.panel .fr-row');
      const panel = await css(p, '.panel', 'background-color');
      await check([['.fr-name', panel, 7], ['.fr-act.go', panel, 4.5], ['.fr-tab', panel, 4.5]]);
      await p.context().close();
    }
    // the people rules type no colours outside the tokens
    const read = (f) => fs.readFileSync(new URL('../client/' + f, import.meta.url), 'utf8');
    const style = read('style.css');
    const blocks = [read('features/dms.css'), read('features/relationships.css'),
      style.slice(style.indexOf('/* the pair (direct messages)'), style.indexOf('.welcome-art .wa-initials {')),
      style.slice(style.indexOf('.head-presence'), style.indexOf('.head-presence') + 200)];
    const typed = /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|(?<![\w-])(white|black)(?![\w-])/i;
    assert.ok(typed.test('color: white;') && typed.test('fill: #fff') && !typed.test('white-space: nowrap'), 'the colour pattern catches colours, not white-space');
    for (const b of blocks) assert.ok(b.length > 40 && !typed.test(b), 'theme tokens only: ' + b.slice(0, 60));
  }

  if (surface === 'phone') {
    const w = await world();
    const p = await open(w.me, PHONE);
    await dmView(p);
    assert.ok(await p.locator('.dm-new').first().isVisible(), 'the drawer holds the conversation list');
    assert.ok(await noHScroll(p), 'no horizontal scroll with the drawer open');
    await p.click('.fr-open');
    await p.waitForSelector('.panel .fr-add');
    await settle(p);
    assert.equal(await p.evaluate(() => document.querySelector('.app').classList.contains('nav-open')), false, 'opening Friends closes the drawer');
    const panel = await box(p, '.panel');
    assert.ok(panel.right <= PHONE.width + 1, 'the panel fits');
    await p.click('#fr-tab-pending');
    const accept = await box(p, '.fr-act[aria-label="Accept devraj"]');
    assert.ok(accept.right <= PHONE.width && accept.x >= 0, 'accept is on screen');
    assert.ok(await noHScroll(p), 'no horizontal scroll with Friends open');
    await p.click('.panel-head button[aria-label="Close panel"]');
    await settle(p);
    const ways = await p.locator('.dm-page .way').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
    const pageBox = await box(p, '.dm-page');
    assert.ok(ways.length === 3 && ways.every((x) => x >= pageBox.w - 48 - 1), `the ways run full width (${ways})`);
    assert.ok(await noHScroll(p), 'no horizontal scroll on the page');
    // a conversation on a phone: its start fits
    await p.click('.nav-toggle'); await settle(p);
    await p.click(row(w.dm1.id));
    await p.waitForSelector('.dm-common');
    const chips = await box(p, '.dm-common');
    assert.ok(chips.right <= PHONE.width, 'common ground fits');
    assert.ok(await noHScroll(p));
  }

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log(`w8 ${surface} passed`);
} finally {
  await env.close();
}
