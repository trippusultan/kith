// The phone keyboard: node verify/w15-keyboard.mjs
// Headless Chrome has no on-screen keyboard, so the two ways browsers make room for one are played out by hand:
//   android  the page itself gets shorter (Chrome with interactive-widget=resizes-content): the viewport shrinks
//   ios      the page keeps its height and the keyboard covers its bottom (Safari): visualViewport.height shrinks
// Either way, with the composer focused at the newest message: the composer sits above the keyboard, the newest message
// is still in view, and the page does not scroll; an open dialog and a side panel end above the keyboard too.
import { start, assert, settle } from './w5-browser.mjs';

const PHONE = { width: 390, height: 844 };
const KB = 340; // a typical phone keyboard with its suggestion strip
const env = await start();
const { call } = env;

// in the page: make the keyboard appear the way the given browser does
const keyboard = async (p, how, open) => {
  if (how === 'android') await p.setViewportSize(open ? { width: PHONE.width, height: PHONE.height - KB } : PHONE);
  else {
    // Safari shrinks the visual viewport and pans the page up by about the keyboard's height to show the field;
    // the pan lasts until the page scrolls itself back to the top
    await p.evaluate(([open, kb]) => {
      const vv = window.visualViewport;
      const h = open ? innerHeight - kb : innerHeight;
      let pan = open ? kb : 0;
      Object.defineProperty(vv, 'height', { configurable: true, get: () => h });
      Object.defineProperty(vv, 'offsetTop', { configurable: true, get: () => pan });
      if (!window.__realScrollTo) window.__realScrollTo = window.scrollTo.bind(window);
      window.scrollTo = (...a) => { pan = 0; window.__realScrollTo(...a); vv.dispatchEvent(new Event('scroll')); };
      vv.dispatchEvent(new Event('resize'));
    }, [open, KB]);
  }
  await settle(p);
  if (how === 'ios' && open) assert.equal(await p.evaluate(() => window.visualViewport.offsetTop), 0, 'ios: the page was scrolled back from the pan');
};
const visibleBottom = (p, how) => p.evaluate(([how, kb]) => (how === 'android' ? innerHeight : innerHeight - kb), [how, KB]);
const rect = (p, sel) => p.locator(sel).last().evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });

try {
  const me = (await call('POST', '/api/auth/register', { body: { username: 'w15_keys', password: 'w15password1' } })).body;
  const g = (await call('POST', '/api/guilds', { token: me.token, body: { name: 'Keys' } })).body;
  const [ch] = (await call('GET', `/api/guilds/${g.id}/channels`, { token: me.token })).body;
  // long messages, paced under the send rate limit (5 at once, then 1 a second), so the list is several screens tall
  for (let i = 1; i <= 8; i++) {
    const r = await call('POST', `/api/channels/${ch.id}/messages`, { token: me.token, body: { content: Array.from({ length: 8 }, (_, k) => `line ${k + 1} of message number ${i}`).join('\n') } });
    assert.equal(r.status, 201, 'seed message ' + i);
    if (i >= 5) await new Promise((res) => setTimeout(res, 1100));
  }

  for (const how of ['android', 'ios']) {
    const p = await env.page(PHONE, { token: me.token, touch: true });
    await p.waitForSelector('.app .composer-input');
    await p.waitForFunction(() => [...document.querySelectorAll('.msg')].some((m) => m.textContent.includes('message number 8')));
    await settle(p);
    await p.locator('.composer-input').tap();
    await keyboard(p, how, true);
    const bottom = await visibleBottom(p, how);
    const comp = await rect(p, '.composer');
    const last = await rect(p, '.msg');
    const list = await rect(p, '.messages');
    const scrolled = await p.evaluate(() => scrollY);
    console.log(`${how}: visible to ${bottom}, composer ends ${Math.round(comp.bottom)}, newest message ${Math.round(last.top)}-${Math.round(last.bottom)} in list ending ${Math.round(list.bottom)}, page scroll ${scrolled}`);
    assert.ok(comp.bottom <= bottom + 1, `${how}: the composer (ends ${comp.bottom}) sits above the keyboard (${bottom})`);
    assert.ok(last.bottom <= list.bottom + 1 && last.bottom > list.top, `${how}: the newest message is still in view`);
    assert.equal(scrolled, 0, `${how}: the page does not scroll`);
    assert.ok(await p.evaluate(() => document.activeElement?.closest('.composer-input') !== null), `${how}: the composer keeps focus`);

    // a dialog with a text field, opened from the drawer
    await keyboard(p, how, false);
    await p.click('.nav-toggle'); await settle(p);
    await p.click('button[aria-label="Join with invite code"]');
    await p.waitForSelector('dialog[open] input');
    await p.locator('dialog[open] input').first().tap();
    await keyboard(p, how, true);
    const dlg = await rect(p, 'dialog[open]');
    console.log(`${how}: dialog ${Math.round(dlg.top)}-${Math.round(dlg.bottom)}`);
    assert.ok(dlg.top >= 0 && dlg.bottom <= bottom + 1, `${how}: the dialog (${dlg.top}-${dlg.bottom}) is above the keyboard (${bottom})`);
    await p.keyboard.press('Escape'); await settle(p);
    if (await p.evaluate(() => document.querySelector('.app').classList.contains('nav-open'))) { await p.click('.nav-close'); await settle(p); }

    // a side panel with a text field: search
    await p.click('button[data-action="search"]');
    await p.waitForSelector('.panel input');
    const panel = await rect(p, '.panel');
    console.log(`${how}: search panel ${Math.round(panel.top)}-${Math.round(panel.bottom)}`);
    assert.ok(panel.bottom <= bottom + 1, `${how}: the search panel (ends ${panel.bottom}) ends above the keyboard (${bottom})`);

    // closing the keyboard gives the room back
    await keyboard(p, how, false);
    const app = await rect(p, '.app');
    assert.ok(Math.abs(app.bottom - PHONE.height) <= 1, `${how}: with the keyboard gone the app fills the screen again (ends ${app.bottom})`);
    await p.context().close();
  }
  assert.deepEqual(env.errors, [], 'no page errors');
  console.log('w15 keyboard passed');
} finally {
  await env.close();
}
