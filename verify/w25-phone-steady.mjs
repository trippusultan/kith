// On a touch phone the message list holds still: opening a message's actions, new messages, tags and saves never move
// the message the reader is looking at, and the open actions survive the list being drawn again.
import assert from 'node:assert/strict';
import { start, settle, PHONE } from './w5-browser.mjs';

const env = await start({ config: { ratelimit: { enabled: false } } });
const { call } = env;
const reg = async (name) => (await call('POST', '/api/auth/register', { body: { username: name, password: 'steady-pass-' + name } })).body;
try {
  const alice = await reg('alice'); const bob = await reg('bob');
  const porch = (await call('POST', '/api/guilds', { token: alice.token, body: { name: 'Porch' } })).body;
  const inv = await call('POST', `/api/guilds/${porch.id}/invites`, { token: alice.token });
  await call('POST', `/api/invites/${inv.body.code}`, { token: bob.token });
  const [general] = (await call('GET', `/api/guilds/${porch.id}/channels`, { token: alice.token })).body;
  const post = async (u, content) => (await call('POST', `/api/channels/${general.id}/messages`, { token: u.token, body: { content } })).body;
  const msgs = [];
  for (let i = 0; i < 60; i++) msgs.push(await post(i % 3 ? bob : alice, `message ${i} ` + 'words '.repeat(1 + (i * 7) % 30)));

  const p = await env.page(PHONE, {
    token: alice.token, touch: true,
    before: (pg) => pg.addInitScript(() => {
      window.__writes = 0;
      const d = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
      Object.defineProperty(Element.prototype, 'scrollTop', { get() { return d.get.call(this); }, set(v) { if (this.classList?.contains('messages')) window.__writes++; d.set.call(this, v); }, configurable: true });
    }),
  });
  await p.waitForSelector('.app .composer-input');
  await settle(p);
  await p.locator('.msg', { hasText: 'message 59 ' }).waitFor();
  // read from the middle of the conversation, away from the newest message
  await p.evaluate(() => { const m = document.querySelector('.messages'); m.scrollTop = m.scrollHeight / 2; });
  await p.waitForTimeout(400);

  // the first message whose top is a third of the way down the list
  const pickId = () => p.evaluate(() => {
    const box = document.querySelector('.messages').getBoundingClientRect();
    return [...document.querySelectorAll('.msg[data-id]')].find((r) => r.getBoundingClientRect().top > box.top + box.height / 3).dataset.id;
  });
  const topOf = (id) => p.evaluate((i) => Math.round(document.querySelector(`.msg[data-id="${i}"]`).getBoundingClientRect().top), id);
  const id = await pickId();
  const still = async (what, act, wait) => {
    const before = await topOf(id);
    await act();
    if (wait) await p.waitForFunction(wait); else await p.waitForTimeout(500);
    await p.waitForTimeout(150);
    assert.equal(await topOf(id) - before, 0, `${what} leaves the message in view where it was`);
  };

  const shown = () => p.locator('.msg').count();
  const n0 = await shown();
  await still('a new message below', () => post(bob, 'a new one from bob'), `document.querySelectorAll('.msg').length > ${n0}`);
  await p.evaluate(() => { window.__writes = 0; });
  // a message scrolled off above the view gains a tag: its tags line pushes everything under it down, unless the list follows
  const aboveId = await p.evaluate(() => {
    const top = document.querySelector('.messages').getBoundingClientRect().top;
    return [...document.querySelectorAll('.msg[data-id]')].filter((r) => r.getBoundingClientRect().bottom < top - 20).pop().dataset.id;
  });
  const above = msgs.find((m) => m.id === aboveId);
  await still('a tag on a message above', () => call('PUT', `/api/users/@me/tags/${general.id}/${above.id}`, { token: alice.token, body: { tags: ['steady'] } }),
    `!!document.querySelector('.msg[data-id="${above.id}"] .tg-tags')`);
  await p.evaluate(() => { window.__writes = 0; });
  await still('saving a message', () => call('PUT', `/api/users/@me/saved/${general.id}/${msgs[10].id}`, { token: alice.token }));
  assert.equal(await p.evaluate(() => window.__writes), 0, 'a redraw that moves nothing does not touch the scroll position (a write stops a fling on iOS)');

  // a tap opens the actions over the message, not as a new row that pushes the list down
  const heights = () => p.evaluate(() => [...document.querySelectorAll('.msg')].reduce((s, r) => s + r.getBoundingClientRect().height, 0));
  const h0 = await heights();
  const row = p.locator(`.msg[data-id="${id}"] .msg-text`);
  const box = await row.boundingBox();
  await still('opening the actions', () => p.touchscreen.tap(box.x + 20, box.y + 6));
  assert.equal(await p.locator(`.msg[data-id="${id}"].touch-open`).count(), 1, 'the tap opens that message\'s actions');
  assert.ok(await p.locator(`.msg[data-id="${id}"] .msg-actions`).isVisible(), 'its actions show');
  assert.equal(Math.round(await heights() - h0), 0, 'no row grows when the actions open');
  const bar = await p.locator(`.msg[data-id="${id}"] .msg-actions`).boundingBox();
  const msgBox = await p.locator(`.msg[data-id="${id}"]`).boundingBox();
  assert.ok(bar.y + bar.height <= PHONE.height && bar.y > PHONE.height / 2, 'the actions sit in one row at the bottom of the screen');
  assert.ok(bar.height < 64, 'in one row');
  assert.ok(bar.y >= msgBox.y + msgBox.height || bar.y + bar.height <= msgBox.y, 'they do not cover the message they belong to');
  const n1 = await shown();
  await still('a new message while the actions are open', () => post(bob, 'another one while the bar is open'), `document.querySelectorAll('.msg').length > ${n1}`);
  assert.equal(await p.locator(`.msg[data-id="${id}"].touch-open`).count(), 1, 'the actions stay open when the list is drawn again');
  await p.screenshot({ path: process.env.TEMP + '/w25-phone-steady.png' });
  await still('closing them', () => p.locator('.chan-title').tap());
  assert.equal(await p.locator('.msg.touch-open').count(), 0, 'a tap elsewhere closes them');
  const n2 = await shown();
  await post(bob, 'one after closing');
  await p.waitForFunction(`document.querySelectorAll('.msg').length > ${n2}`);
  assert.equal(await p.locator('.msg.touch-open').count(), 0, 'and they stay closed after a redraw');

  // picking an action closes the tray: Reply needs the composer the tray sits over
  const reopen = async () => { const b = await row.boundingBox(); await p.touchscreen.tap(b.x + 20, b.y + 6); await p.locator('.msg.touch-open').waitFor(); };
  await reopen();
  await p.locator(`.msg[data-id="${id}"] .msg-actions [data-action="reply"]`).tap();
  assert.equal(await p.locator('.msg.touch-open').count(), 0, 'an action closes the tray');
  assert.ok(await p.evaluate(() => { const i = document.querySelector('.composer-input'); const b = i.getBoundingClientRect(); return document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2) === i; }),
    'the composer is not covered after Reply');
  await p.locator('.chan-title').tap();
  // the reaction picker still opens by its button, down at the tray, not in a corner of the screen
  await reopen();
  await p.locator(`.msg[data-id="${id}"] .msg-actions [data-action="add-reaction"]`).tap();
  const picker = await p.locator('.rx-picker').boundingBox();
  assert.ok(picker && picker.y > PHONE.height / 2, 'the reaction picker opens next to the React button');
  assert.equal(await p.locator('.msg.touch-open').count(), 0, 'and the tray closes');
  await p.keyboard.press('Escape');
  await p.locator('.rx-picker').waitFor({ state: 'detached' });
  // scrolling the message out of view closes its actions, which would otherwise point at nothing on screen
  await reopen();
  await p.evaluate(() => { const m = document.querySelector('.messages'); m.scrollTop -= m.clientHeight * 2; });
  await p.waitForFunction(() => !document.querySelector('.msg.touch-open'));

  // at the bottom, a new message still scrolls into view
  await p.evaluate(() => { const m = document.querySelector('.messages'); m.scrollTop = m.scrollHeight; });
  await p.waitForTimeout(300);
  await post(bob, 'the newest one');
  await p.locator('.msg', { hasText: 'the newest one' }).waitFor();
  await p.waitForTimeout(200);
  assert.ok(await p.evaluate(() => { const m = document.querySelector('.messages'); return m.scrollHeight - m.scrollTop - m.clientHeight < 4; }), 'a reader at the bottom follows new messages');
  assert.deepEqual(env.errors, []);
  console.log('w25 phone steady: ok');
} finally { await env.close(); }
