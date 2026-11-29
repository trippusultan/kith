// Browser check for the narrow-screen drawer, in installed Chrome.
import { start, assert, box, noHScroll, settle, PHONE, DESKTOP } from './w5-browser.mjs';

const env = await start();
try {
  const { call } = env;
  const owner = (await call('POST', '/api/auth/register', { body: { username: 'w5_owner', password: 'ownerpass1' } })).body;
  const other = (await call('POST', '/api/auth/register', { body: { username: 'w5_other', password: 'otherpass1' } })).body;
  const guild = (await call('POST', '/api/guilds', { token: owner.token, body: { name: 'Drawer Test' } })).body;
  const side = (await call('POST', `/api/guilds/${guild.id}/channels`, { token: owner.token, body: { name: 'side-room' } })).body;
  const { code } = (await call('POST', `/api/guilds/${guild.id}/invites`, { token: owner.token })).body;
  await call('POST', `/api/invites/${code}`, { token: other.token });

  const p = await env.page(PHONE, { token: owner.token });
  await p.waitForSelector('.app .main-head .nav-toggle');
  await p.locator('.gicon', { hasText: /^D/ }).first().evaluate((el) => el.click()); // pick the space even while the rail is closed
  await p.waitForFunction(() => document.querySelector('.chan.active'));
  await settle(p);

  const state = () => p.evaluate(() => {
    const app = document.querySelector('.app'); const r = (s) => document.querySelector(s).getBoundingClientRect();
    return {
      open: app.classList.contains('nav-open'), expanded: document.querySelector('.nav-toggle').getAttribute('aria-expanded'),
      railRight: r('.rail').right, sideLeft: r('.side').left, sideRight: r('.side').right, mainLeft: r('.main').left, mainWidth: r('.main').width,
      railInert: document.querySelector('.rail').inert, sideInert: document.querySelector('.side').inert, mainInert: document.querySelector('.main').inert,
      focusIn: document.activeElement?.closest('.side') ? 'side' : document.activeElement?.classList.contains('nav-toggle') ? 'toggle' : document.activeElement?.tagName,
    };
  });

  // closed: the conversation has the whole width, the columns are off-screen and unfocusable
  let st = await state();
  assert.equal(st.open, false); assert.equal(st.expanded, 'false');
  assert.ok(st.railRight <= 0 && st.sideRight <= 0, `drawer is off-screen when closed (${st.railRight}, ${st.sideRight})`);
  assert.equal(st.mainLeft, 0); assert.equal(Math.round(st.mainWidth), PHONE.width, 'main column fills the phone');
  assert.deepEqual([st.railInert, st.sideInert, st.mainInert], [true, true, false], 'closed drawer is inert');
  assert.ok(await noHScroll(p), 'no horizontal scroll with the drawer closed');

  // open with the button: both columns slide in, focus lands on the current channel, the conversation goes inert
  await p.click('.nav-toggle'); await settle(p);
  st = await state();
  assert.equal(st.open, true); assert.equal(st.expanded, 'true');
  assert.ok(st.railRight === 60 && st.sideLeft === 60 && st.sideRight < PHONE.width - 40, `drawer is on-screen (${st.railRight}, ${st.sideLeft}, ${st.sideRight})`);
  assert.deepEqual([st.railInert, st.sideInert, st.mainInert], [false, false, true], 'open drawer takes focus from the conversation');
  assert.equal(st.focusIn, 'side', 'focus moves into the drawer');
  assert.ok(await p.locator('.chan.active').evaluate((el) => el === document.activeElement), 'focus is on the current channel');
  assert.ok(await p.locator('.nav-close').isVisible(), 'the drawer has its own close button');
  assert.ok(await noHScroll(p), 'no horizontal scroll with the drawer open');

  // Escape closes and returns focus to the button
  await p.keyboard.press('Escape'); await settle(p);
  st = await state();
  assert.equal(st.open, false); assert.ok(st.sideRight <= 0); assert.equal(st.focusIn, 'toggle', 'focus returns to the menu button');

  // the backdrop closes
  await p.click('.nav-toggle'); await settle(p);
  await p.mouse.click(PHONE.width - 12, PHONE.height / 2); await settle(p);
  assert.equal((await state()).open, false, 'tapping the backdrop closes the drawer');

  // the close button closes
  await p.click('.nav-toggle'); await settle(p);
  await p.click('.nav-close'); await settle(p);
  st = await state();
  assert.equal(st.open, false, 'the close button closes the drawer'); assert.equal(st.focusIn, 'toggle');

  // unread elsewhere puts a dot on the menu button
  assert.ok(!(await p.locator('.nav-dot').isVisible()), 'no dot with nothing unread');
  await call('POST', `/api/channels/${side.id}/messages`, { token: other.token, body: { content: 'over here' } });
  await p.waitForSelector('.nav-dot', { state: 'visible', timeout: 5000 });

  // picking a channel switches and closes
  await p.click('.nav-toggle'); await settle(p);
  await p.locator('.chan', { hasText: 'side-room' }).click(); await settle(p);
  st = await state();
  assert.equal(st.open, false, 'picking a channel closes the drawer');
  assert.match(await p.locator('.chan-title').textContent(), /side-room/, 'the picked channel is open');
  await p.waitForSelector('.nav-dot', { state: 'hidden', timeout: 5000 });

  // widening the window while open puts the columns back inline and drops every drawer state
  await p.click('.nav-toggle'); await settle(p);
  await p.setViewportSize(DESKTOP); await settle(p);
  st = await state();
  assert.equal(st.open, false, 'drawer state drops on desktop');
  assert.ok(!(await p.locator('.nav-toggle').isVisible()) && !(await p.locator('.nav-close').isVisible()), 'no drawer controls on desktop');
  assert.ok(st.railRight === 60 && st.sideLeft === 60 && st.mainLeft >= 290, `columns are inline on desktop (${st.railRight}, ${st.sideLeft}, ${st.mainLeft})`);
  assert.deepEqual([st.railInert, st.sideInert, st.mainInert], [false, false, false], 'nothing is inert on desktop');

  // a desktop page never shows the button
  const d = await env.page(DESKTOP, { token: owner.token });
  await d.waitForSelector('.app .main-head');
  assert.ok(!(await d.locator('.nav-toggle').isVisible()), 'menu button hidden on desktop');

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log('w5 drawer passed');
} finally {
  await env.close();
}
