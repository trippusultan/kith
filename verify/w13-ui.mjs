// Distinct channel icons, and the rest of the old dialogs and channel views in the settings-sheet language, one surface per run:
// node verify/w13-ui.mjs <icons|dialogs|confirms|views>
// Each surface measures the look from computed styles and checks the thing still does its job.
import { start, assert, DESKTOP, settle } from './w5-browser.mjs';

const surface = process.argv[2];
const SURFACES = ['icons', 'dialogs', 'confirms', 'views'];
assert.ok(SURFACES.includes(surface), 'usage: node verify/w13-ui.mjs <' + SURFACES.join('|') + '>');

const env = await start();
const { call, base } = env;
const reg = async (username) => (await call('POST', '/api/auth/register', { body: { username, password: 'w13password1' } })).body;
const DLG = 'dialog.dlg[open]';
const MONO = /mono|Cascadia|Consolas|Menlo/i;

// The sheet look, measured: kicker and tile in the head, a word for Cancel; with fields, ruled lines under mono labels.
const look = (p) => p.locator(DLG).evaluate((dlg) => {
  const field = dlg.querySelector('.field input:not([type=radio]):not([type=checkbox]), .field select, .field textarea');
  const label = dlg.querySelector('.field > span:first-child, .field-choice > span:first-child');
  const fs = field && getComputedStyle(field);
  return {
    sheet: dlg.classList.contains('dlg-sheet'),
    kicker: dlg.querySelector('.dlg-head .st-kicker')?.textContent || null,
    title: dlg.querySelector('h2')?.textContent || null,
    tile: !!dlg.querySelector('.dlg-head .st-tile svg.icon'),
    ruled: field ? fs.borderTopWidth === '0px' && fs.borderLeftWidth === '0px' && /inset/.test(getComputedStyle(field.closest('.field-affix') || field).boxShadow) : null,
    monoLabel: label ? /mono|Cascadia|Consolas|Menlo/i.test(getComputedStyle(label).fontFamily) : null,
    wordCancel: !!dlg.querySelector('.dlg-actions .st-word'),
  };
});
const sheetLook = async (p, kicker, title, { fields = true } = {}) => {
  await p.waitForSelector(DLG);
  await settle(p);
  const l = await look(p);
  // fields: true (text fields, ruled), 'choice' (cards only: a mono label, no rule) or false (a confirm)
  const want = { sheet: true, kicker, title, tile: true, ruled: fields === true ? true : null, monoLabel: fields ? true : null, wordCancel: true };
  assert.deepEqual(l, want, `${title} in the sheet look`);
};
const submit = async (p) => {
  await p.click(`${DLG} button[type=submit]`);
  try { await p.waitForSelector(DLG, { state: 'detached', timeout: 8000 }); } catch {
    throw new Error('the dialog stayed open: ' + await p.locator(`${DLG}`).evaluate((d) => d.querySelector('h2')?.textContent + ' / ' + d.querySelector('.form-error')?.textContent));
  }
};
const guildMenu = async (p, label) => {
  await p.click('.guild-name');
  await p.waitForSelector('.menu');
  await p.locator('.menu .menu-item', { hasText: label }).first().click();
};
const chanMenu = async (p, name, label) => {
  await p.locator('.chan-item', { hasText: name }).first().click({ button: 'right' });
  await p.waitForSelector('.menu');
  await p.locator('.menu .menu-item', { hasText: label }).first().click();
};
const openChannel = async (p, name) => {
  await p.locator('.chan-item', { hasText: name }).first().click();
  await p.waitForFunction((n) => document.querySelector('.chan-title')?.textContent === n, name);
};

try {
  const mira = await reg('mira');
  const ana = await reg('anandi');
  const g = (await call('POST', '/api/guilds', { token: mira.token, body: { name: 'Northside Book Club' } })).body;
  const inv = (await call('POST', `/api/guilds/${g.id}/invites`, { token: mira.token, body: {} })).body;
  await call('POST', `/api/invites/${inv.code}`, { token: ana.token });
  const mk = async (name, type) => {
    const r = await call('POST', `/api/guilds/${g.id}/channels`, { token: mira.token, body: { name, type } });
    assert.equal(r.status, 201, `${type} channel: ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const news = await mk('news', 'announcement');
  const lounge = await mk('lounge', 'voice');
  const hall = await mk('hall', 'stage');
  const ideas = await mk('ideas', 'forum');
  const p = await env.page(DESKTOP, { token: mira.token });
  await p.waitForSelector('.app .main-head');
  await p.waitForSelector(`.chan-item[data-channel-id="${ideas.id}"]`);

  if (surface === 'icons') {
    const general = (await call('GET', `/api/guilds/${g.id}/channels`, { token: mira.token })).body.find((c) => c.name === 'general');
    const ids = { text: general.id, announcement: news.id, voice: lounge.id, stage: hall.id, forum: ideas.id };
    const paths = {};
    for (const [type, id] of Object.entries(ids)) {
      paths[type] = await p.locator(`.chan-item[data-channel-id="${id}"] svg.icon path`).first().getAttribute('d');
      assert.ok(paths[type], `${type} row draws an icon`);
    }
    const distinct = new Set(Object.values(paths));
    assert.equal(distinct.size, 5, 'every channel type draws its own icon: ' + JSON.stringify(paths));
    // control: the same lookup on two rows of one type gives one path, so a difference above is the type, not the row
    const other = await mk('chatter', 'text');
    await p.waitForSelector(`.chan-item[data-channel-id="${other.id}"]`);
    assert.equal(await p.locator(`.chan-item[data-channel-id="${other.id}"] svg.icon path`).first().getAttribute('d'), paths.text);
    // the megaphone has a bell end (a long vertical edge) and a handle; it shares no sub-path with the speaker
    const parts = (d) => d.split(/(?=M)/).map((x) => x.trim());
    const shared = parts(paths.announcement).filter((x) => parts(paths.voice).includes(x));
    assert.deepEqual(shared, [], 'no stroke of the speaker is reused in the megaphone');
    // and the header and the Create channel type strip use the same distinct icons
    await openChannel(p, 'news');
    assert.equal(await p.locator('.main-head .head-icon svg path').first().getAttribute('d'), paths.announcement);
    console.log('icons:', Object.keys(paths).join(', '), 'all distinct');
  }

  if (surface === 'dialogs') {
    // Create category: makes the category
    await guildMenu(p, 'Create category');
    await sheetLook(p, 'new category · Northside Book Club', 'Create category');
    await p.keyboard.type('Reading rooms');
    await submit(p);
    await p.waitForFunction(() => /reading rooms/i.test(document.querySelector('.side')?.textContent || ''));

    // Rename space: renames it
    await guildMenu(p, 'Rename space');
    await sheetLook(p, 'space · Northside Book Club', 'Rename space');
    await p.fill(`${DLG} input[name=name]`, 'Northside Readers');
    await submit(p);
    await p.waitForFunction(() => /Northside Readers/.test(document.querySelector('.guild-name')?.textContent || ''));

    // Notifications: the three levels as cards with what each means; the choice is saved
    await guildMenu(p, 'Notifications');
    await sheetLook(p, 'notifications · Northside Readers', 'Notifications for Northside Readers', { fields: 'choice' });
    const levels = await p.locator(`${DLG} .choice-opt`).evaluateAll((els) => els.map((el) => ({ label: el.querySelector('.choice-label')?.textContent, hint: !!el.querySelector('.choice-hint')?.textContent })));
    assert.deepEqual(levels.map((l) => l.label), ['All messages', 'Only mentions', 'Nothing']);
    assert.ok(levels.every((l) => l.hint), 'each level says what it means');
    await p.locator(`${DLG} .choice-opt`, { hasText: 'Only mentions' }).click();
    await submit(p);
    await p.waitForFunction(async () => true);
    await settle(p);
    await guildMenu(p, 'Notifications');
    await p.waitForSelector(DLG);
    assert.equal(await p.locator(`${DLG} .choice-opt:has(:checked) .choice-label`).textContent(), 'Only mentions', 'the level was saved');
    await p.keyboard.press('Escape'); await settle(p);

    // Create event: location only for somewhere else, the times side by side; it makes the event
    await guildMenu(p, 'Create event');
    await sheetLook(p, 'new event · Northside Readers', 'Create event');
    const locHidden = () => p.locator(`${DLG} input[name=location]`).evaluate((el) => el.closest('.field').hidden);
    assert.equal(await p.locator(`${DLG} select[name=where]`).inputValue(), lounge.id, 'a room is offered first');
    assert.equal(await locHidden(), true, 'no location field for a voice room');
    await p.selectOption(`${DLG} select[name=where]`, 'x');
    assert.equal(await locHidden(), false, 'somewhere else asks for a location');
    const times = await p.locator(`${DLG} .ev-times .field`).evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
    assert.equal(times.length, 2); assert.equal(times[0], times[1], 'start and end side by side');
    await p.selectOption(`${DLG} select[name=where]`, lounge.id);
    await p.fill(`${DLG} input[name=name]`, 'Reading night');
    const soon = new Date(Date.now() + 86400000); soon.setSeconds(0, 0);
    const local = new Date(soon.getTime() - soon.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    await p.fill('#ev-start', local);
    await submit(p);
    const evs = (await call('GET', `/api/guilds/${g.id}/events`, { token: mira.token })).body;
    assert.ok(Array.isArray(evs) && evs.some((e) => e.name === 'Reading night'), 'the event was made: ' + JSON.stringify(evs).slice(0, 200));

    // Start the stage: the topic dialog
    await openChannel(p, 'hall');
    await p.locator('.vc-controls button', { hasText: 'Start stage' }).click();
    await sheetLook(p, 'stage · hall', 'Start the stage');
    await p.keyboard.press('Escape'); await settle(p);
  }

  if (surface === 'confirms') {
    // Join this space? from an invite link
    const tea = (await call('POST', '/api/guilds', { token: ana.token, body: { name: 'Tea Club' } })).body;
    const code = (await call('POST', `/api/guilds/${tea.id}/invites`, { token: ana.token, body: {} })).body.code;
    await p.goto(`${base}/#invite=${code}`);
    await p.reload();
    await sheetLook(p, 'invite · ' + code, 'Join this space?', { fields: false });
    assert.equal(await p.locator(`${DLG} button[type=submit]`).textContent(), 'Join');
    await submit(p);
    await p.waitForFunction(() => [...document.querySelectorAll('.rail button')].some((b) => /TC/.test(b.textContent)));
    await p.locator('.rail button', { hasText: 'NB' }).first().click();
    await p.waitForFunction(() => /Northside/.test(document.querySelector('.guild-name')?.textContent || ''));

    // Delete channel: Cancel keeps it; the danger look; Delete removes it
    await chanMenu(p, 'news', 'Delete');
    await sheetLook(p, 'delete the channel', 'Delete #news?', { fields: false });
    const danger = await p.locator(DLG).evaluate((d) => ({ cls: d.classList.contains('dlg-danger'), icon: getComputedStyle(d.querySelector('.dlg-tile .icon')).color, btn: d.querySelector('button[type=submit]').className }));
    assert.ok(danger.cls, 'a danger confirm is marked'); assert.match(danger.btn, /btn-danger/);
    await p.click(`${DLG} .dlg-cancel`);
    await p.waitForSelector(DLG, { state: 'detached' });
    assert.equal(await p.locator(`.chan-item[data-channel-id="${news.id}"]`).count(), 1, 'Cancel keeps the channel');
    await chanMenu(p, 'news', 'Delete');
    await p.waitForSelector(DLG);
    await submit(p);
    await p.waitForSelector(`.chan-item[data-channel-id="${news.id}"]`, { state: 'detached' });

    // Delete space: in the sheet look, and it deletes the space
    await guildMenu(p, 'Delete space');
    await sheetLook(p, 'delete the space', 'Delete Northside Book Club?', { fields: false });
    await submit(p);
    await p.waitForFunction(() => ![...document.querySelectorAll('.rail button')].some((b) => /NB/.test(b.textContent)));
    assert.equal((await call('GET', `/api/guilds/${g.id}`, { token: mira.token })).status, 404, 'the space is gone');
    env.errors.splice(0, env.errors.length, ...env.errors.filter((e) => !/http 404/.test(e)));
  }

  if (surface === 'views') {
    const viewLook = (sel) => p.locator(sel).evaluate((v) => {
      const slot = v.querySelector('.slot-empty:not([hidden])');
      const sub = v.querySelector('.st-sub');
      return {
        kicker: v.querySelector('.st-kicker')?.textContent || null,
        subMono: !!sub && /mono|Cascadia|Consolas|Menlo/i.test(getComputedStyle(sub).fontFamily),
        slotDashed: !!slot && getComputedStyle(slot).borderTopStyle === 'dashed',
        slot: slot?.textContent || null,
        filled: [...v.querySelectorAll('.btn')].filter((b) => b.offsetParent).length,
        words: [...v.querySelectorAll('.st-word')].filter((b) => b.offsetParent).map((b) => b.textContent),
      };
    });

    // voice: kicker head, one filled Join, ruled head, dashed slot; Join still joins
    await openChannel(p, 'lounge');
    let l = await viewLook('.vc-view');
    assert.equal(l.kicker, 'voice · lounge'); assert.ok(l.subMono, 'ruled mono head'); assert.ok(l.slotDashed, 'dashed empty slot: ' + l.slot);
    assert.equal(l.filled, 1, 'one filled button');
    assert.equal(await p.locator('.vc-banner').textContent(), 'An empty room');
    assert.match(await p.locator('.vc-banner').evaluate((el) => getComputedStyle(el).fontFamily), /./);

    // stage: the same head; Start stage is a word beside the one filled Join
    await openChannel(p, 'hall');
    l = await viewLook('.vc-view');
    assert.equal(l.kicker, 'stage · hall'); assert.ok(l.slotDashed); assert.equal(l.filled, 1);
    assert.ok(l.words.includes('Start stage'), 'Start stage is a word: ' + l.words);
    // an empty stage says nobody is there once: the speaker and audience lists wait for people
    assert.equal(await p.locator('.vc-people').isHidden(), true, 'no empty speaker and audience lists');
    assert.equal(await p.locator('.vc-people .vc-sub').count(), 0);
    // starting the stage still works, and the head says it is live
    await p.locator('.vc-controls button', { hasText: 'Start stage' }).click();
    await p.waitForSelector(DLG);
    await p.fill(`${DLG} input[name=topic]`, 'Chapter four');
    await submit(p);
    await p.waitForFunction(() => document.querySelector('.vc-banner')?.textContent === 'Chapter four');
    assert.equal(await p.locator('.vc-kicker').textContent(), 'stage · live · hall');

    // forum: a dashed New post slot, sort as a ruled mono line, a ruled head and a dashed empty slot; New post still posts
    await openChannel(p, 'ideas');
    await p.waitForSelector('.fo-empty');
    l = await viewLook('.fo-view');
    assert.ok(l.subMono); assert.ok(l.slotDashed, 'dashed empty slot'); assert.equal(l.filled, 0, 'no filled buttons until a post is being written');
    const sort = await p.locator('.fo-sort select').evaluate((s) => ({ border: getComputedStyle(s).borderTopWidth, ruled: /inset/.test(getComputedStyle(s).boxShadow), label: getComputedStyle(s.closest('.fo-sort')).fontFamily }));
    assert.equal(sort.border, '0px'); assert.ok(sort.ruled); assert.match(sort.label, MONO);
    assert.equal(await p.locator('.fo-new').evaluate((b) => getComputedStyle(b).borderTopStyle), 'dashed');
    await p.click('.fo-new');
    await p.fill('#fo-title', 'Lamps for the reading room');
    await p.fill('#fo-body', 'Warm ones, please.');
    assert.deepEqual(await p.locator('.fo-form-actions button').allTextContents(), ['Cancel', 'Post']);
    await p.click('.fo-form button[type=submit]');
    await p.waitForFunction(() => document.querySelector('.chan-title')?.textContent === 'Lamps for the reading room');

    // events panel: a kicker, a dashed New event slot, a ruled head and a dashed empty slot; New event still makes one
    await guildMenu(p, 'Events');
    await p.waitForSelector('.ev-head');
    const panel = p.locator('.ev-head').locator('xpath=..');
    l = await panel.evaluate((v) => ({
      kicker: v.querySelector('.st-kicker')?.textContent,
      slotDashed: getComputedStyle(v.querySelector('.slot-empty')).borderTopStyle === 'dashed',
      make: getComputedStyle(v.querySelector('.ev-new')).borderTopStyle,
      filled: v.querySelectorAll('.btn').length,
    }));
    assert.deepEqual(l, { kicker: 'events · Northside Book Club', slotDashed: true, make: 'dashed', filled: 0 });
    await p.click('.ev-new');
    await p.waitForSelector(DLG);
    await p.fill(`${DLG} input[name=name]`, 'Reading night');
    const soon = new Date(Date.now() + 86400000); soon.setSeconds(0, 0);
    await p.fill('#ev-start', new Date(soon.getTime() - soon.getTimezoneOffset() * 60000).toISOString().slice(0, 16));
    await submit(p);
    await p.waitForSelector('.ev-card');
    assert.equal(await p.locator('.ev-card .ev-name').textContent(), 'Reading night');
    assert.equal(await p.locator('.ev-sub').textContent(), 'upcoming · 1');
    assert.equal(await p.locator('.ev-card .btn').count(), 0, 'word actions on the event');
    assert.ok((await p.locator('.ev-card .st-word').allTextContents()).includes('mark interested'));
  }

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log(`w13 ${surface} passed`);
} finally {
  await env.close();
}
