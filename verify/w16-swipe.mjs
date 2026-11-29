// Slide gestures with haptics on a phone: node verify/w16-swipe.mjs
// Real touch input through Chrome's DevTools protocol (so touch-action and the browser's own scrolling take part), with
// navigator.vibrate counted. Checks: sliding the conversation right pulls the drawer out and ticks once; sliding it left
// puts it away and ticks once; a short slide that is let go early does nothing and does not tick; a vertical scroll is
// not a gesture; sliding a message left starts a reply and ticks once; switching Sign in / Create account ticks.
import { start, assert, settle } from './w5-browser.mjs';

const PHONE = { width: 390, height: 844 };
const env = await start();
const { call } = env;

const counted = (p) => p.addInitScript(() => {
  window.__ticks = 0;
  Object.defineProperty(navigator, 'vibrate', { configurable: true, value: () => { window.__ticks++; return true; } });
});
const ticks = (p) => p.evaluate(() => window.__ticks);

// a finger from (x0, y0) to (x1, y1) in `steps` moves, then lifted
async function slide(p, [x0, y0], [x1, y1], { steps = 12, ms = 12, wait = true } = {}) {
  const cdp = await p.context().newCDPSession(p);
  const at = (x, y) => [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(x0, y0) });
  for (let i = 1; i <= steps; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps) });
    await p.waitForTimeout(ms);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
  if (wait) await settle(p);
}
const open = (p) => p.evaluate(() => document.querySelector('.app').classList.contains('nav-open'));

try {
  // the sign-in switch ticks when it changes half, not when the chosen half is tapped again
  const a = await env.page(PHONE, { touch: true, before: counted });
  await a.waitForSelector('.auth-modes');
  await a.locator('.auth-mode[data-mode="login"]').tap();
  assert.equal(await ticks(a), 0, 'tapping the chosen half again does not tick');
  await a.locator('.auth-mode[data-mode="register"]').tap();
  assert.equal(await ticks(a), 1, 'switching to Create account ticks once');
  await a.context().close();

  const me = (await call('POST', '/api/auth/register', { body: { username: 'w16_swipe', password: 'w16password1' } })).body;
  const g = (await call('POST', '/api/guilds', { token: me.token, body: { name: 'Swipes' } })).body;
  const [ch] = (await call('GET', `/api/guilds/${g.id}/channels`, { token: me.token })).body;
  for (let i = 1; i <= 5; i++) {
    const r = await call('POST', `/api/channels/${ch.id}/messages`, { token: me.token, body: { content: Array.from({ length: 6 }, (_, k) => `line ${k + 1} of note ${i}`).join('\n') } });
    assert.equal(r.status, 201, 'seed ' + i);
  }

  const p = await env.page(PHONE, { token: me.token, touch: true, before: counted });
  await p.waitForSelector('.app .composer-input');
  await p.waitForFunction(() => [...document.querySelectorAll('.msg')].some((m) => m.textContent.includes('note 5')));
  await settle(p);
  const midY = 300;

  // a vertical scroll is the browser's: no drawer, no tick
  await slide(p, [200, 600], [205, 300]);
  assert.equal(await open(p), false, 'a vertical scroll does not open the drawer');
  assert.equal(await ticks(p), 0, 'a vertical scroll does not tick');

  // a short slide let go slowly before the halfway point: the drawer goes back, no tick
  await slide(p, [80, midY], [140, midY], { steps: 12, ms: 40 });
  assert.equal(await open(p), false, 'a short, slow slide leaves the drawer closed');
  assert.equal(await ticks(p), 0, 'and does not tick');

  // slide right across the conversation: the drawer follows and opens, one tick
  await slide(p, [60, midY], [330, midY]);
  assert.equal(await open(p), true, 'sliding right opens the drawer');
  assert.equal(await ticks(p), 1, 'one tick when the slide passed the point of opening');
  assert.equal(await p.evaluate(() => document.querySelector('.app').style.getPropertyValue('--nav-x')), '', 'the drag styles are cleared');

  // slide left across the open drawer: it closes, one more tick
  await slide(p, [300, midY], [40, midY]);
  assert.equal(await open(p), false, 'sliding left closes the drawer');
  assert.equal(await ticks(p), 2, 'one tick for closing');

  // slide the newest message left: the reply bar opens for it, one tick
  const row = p.locator('.msg').last();
  const r = await row.evaluate((el) => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; });
  const y = r.y + Math.min(r.h / 2, 30);
  const x = Math.min(r.x + r.w, PHONE.width) - 60; // the row runs past the screen edge; the edge itself is the browser's
  await slide(p, [x, y], [x - 110, y]);
  assert.ok(await p.locator('.reply-bar').isVisible(), 'sliding a message left starts a reply');
  assert.match(await p.locator('.reply-bar').textContent(), /Replying to/);
  assert.equal(await ticks(p), 3, 'one tick for the reply');
  assert.equal(await open(p), false, 'a left slide on a message does not touch the drawer');
  assert.equal(await p.locator('.msg.swiping').count(), 0, 'the row settles back');
  assert.equal(await p.locator('.msg.touch-open').count(), 0, 'lifting the finger after a slide is not a tap that opens the actions');

  // iOS path (no vibrate): two quick slides in a row each flip the hidden switch, so each ticks; the first slide's
  // tap blocker must not cancel the second slide's tick
  await p.evaluate(() => {
    Object.defineProperty(navigator, 'vibrate', { configurable: true, value: undefined });
    window.__flips = 0;
    document.addEventListener('change', (e) => { if (e.target.hasAttribute?.('switch')) window.__flips++; }, true);
  });
  await slide(p, [60, midY], [330, midY], { wait: false });
  await slide(p, [300, midY], [40, midY]);
  assert.equal(await open(p), false, 'the quick open and close both acted');
  assert.equal(await p.evaluate(() => window.__flips), 2, 'both quick slides ticked on the iOS path');

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log('w16 swipe passed');
} finally {
  await env.close();
}
