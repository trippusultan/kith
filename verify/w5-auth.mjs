// Browser check for the sign-in screen, in installed Chrome at desktop and phone widths.
import { start, assert, box, noHScroll, PHONE, DESKTOP } from './w5-browser.mjs';

const env = await start();
try {
  await env.call('POST', '/api/auth/register', { body: { username: 'w5_known', password: 'knownpass1' } });

  // desktop: one centred column on an empty sheet: the mark, the word, its definition, then the form
  const p = await env.page(DESKTOP);
  await p.waitForSelector('.auth-form');
  const risen = (pg) => pg.waitForFunction(() => document.getAnimations().every((a) => a.animationName !== 'auth-rise' || a.playState === 'finished'));
  await risen(p); // measure the column once it has risen in
  const col = await box(p, '.auth-col'); const word = await box(p, '.auth-word'); const form = await box(p, '.auth-form');
  assert.ok(Math.abs(col.x + col.w / 2 - DESKTOP.width / 2) <= 2 && col.w <= 361, `the column is centred and narrow (${col.x}+${col.w})`);
  assert.ok(word.h >= 60 && form.y > word.bottom, `the word is set large above the form (${word.h}px)`);
  // the mark as two voices: a WebGL canvas that settles with the lens in the theme's accent, on the same paper as the sheet
  const mark = await box(p, '.auth-figure .auth-voices');
  assert.ok(mark.w >= 400 && mark.h >= 150 && mark.bottom <= word.y + 8, `the figure is drawn above the word (${mark.w}x${mark.h}, ends ${mark.bottom}, word at ${word.y})`);
  assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('.auth')).backgroundColor),
    await p.evaluate(() => { const d = document.createElement('div'); d.style.color = getComputedStyle(document.documentElement).getPropertyValue('--hearth'); document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; }), 'the sheet is the paper the canvas paints');
  await p.waitForFunction(() => Number(document.querySelector('.auth-voices')?.dataset.t) >= 5.2, null, { timeout: 9000 });
  const lens = await p.evaluate(() => {
    const c = document.querySelector('.auth-voices'); const gl = c.getContext('webgl'); const px = new Uint8Array(4);
    const s = (Math.min(c.width, c.height) * 0.56) / 36;
    gl.readPixels(Math.round(c.width / 2), Math.round(c.height - (c.height / 2 - 1.5 * s)), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const accent = getComputedStyle(document.querySelector('.auth')).getPropertyValue('--accent').trim();
    const want = [1, 3, 5].map((i) => parseInt(accent.slice(i, i + 2), 16));
    return { px: [...px.slice(0, 3)], want };
  });
  assert.ok(lens.px.every((v, i) => Math.abs(v - lens.want[i]) <= 24), `the shared lens settles in the accent (${lens.px} vs ${lens.want})`);
  assert.equal(await p.locator('.auth-figure').getAttribute('aria-hidden'), 'true', 'the figure is decorative to assistive tech');
  assert.equal(await p.locator('.auth-corner').count(), 4, 'compass crosses hold the four corners');
  assert.match(await p.locator('.auth-def').textContent(), /noun.*friends and neighbours/, 'the word is defined');
  assert.equal(await p.locator('h1').count(), 1, 'one h1');
  assert.equal(await p.locator('h1').textContent(), 'kith');
  assert.equal(await p.locator('.auth-mode[aria-pressed="true"]').textContent(), 'Sign in', 'sign in is the chosen half');
  assert.ok(await noHScroll(p), 'no horizontal scroll on desktop');
  assert.equal(await p.evaluate(() => document.activeElement?.id), 'au-user', 'the username field has focus');

  // wrong password: inline error, no navigation; Chrome logs the refused request, and that one 401 is the only error allowed
  assert.deepEqual(env.errors, [], 'no page errors before the failed sign-in');
  await p.fill('#au-user', 'w5_known'); await p.fill('#au-pass', 'wrongpass1');
  await p.click('.auth-form button[type=submit]');
  await p.waitForFunction(() => document.querySelector('.form-error')?.textContent.trim().length > 0);
  assert.deepEqual(env.errors, ['http 401 /api/auth/login'], 'the failed sign-in logs only its 401');
  env.errors.length = 0;
  assert.ok(await p.locator('.form-error').isVisible(), 'the error shows inside the form');
  assert.ok(await p.locator('.auth-form').isVisible(), 'still on the sign-in form');

  // switch to sign-up: the highlighter slides to the other half, the button and the password hint change; the error clears
  const bar = () => p.evaluate(() => getComputedStyle(document.querySelector('.auth-modes'), '::before').transform);
  const barAtSignIn = await bar();
  await p.click('.auth-mode[data-mode="register"]');
  assert.equal(await p.locator('.auth-mode[aria-pressed="true"]').textContent(), 'Create account');
  await p.waitForTimeout(400);
  assert.notEqual(await bar(), barAtSignIn, 'the highlighter moved to the chosen half');
  assert.ok(await p.locator('.field-hint').isVisible(), 'sign-up shows the password hint');
  assert.equal(await p.locator('.form-error').textContent(), '', 'switching mode clears the error');
  assert.equal(await p.locator('.auth-form button[type=submit]').textContent(), 'Create account');
  await p.click('.auth-mode[data-mode="login"]');
  assert.equal(await p.locator('.auth-mode[aria-pressed="true"]').textContent(), 'Sign in');
  assert.equal(await p.locator('.auth-form button[type=submit]').textContent(), 'Sign in');
  assert.ok(!(await p.locator('.field-hint').isVisible()), 'sign-in hides the password hint');

  // sign up for real and land in the app
  await p.click('.auth-mode[data-mode="register"]');
  await p.fill('#au-user', 'w5_new'); await p.fill('#au-pass', 'newpass12');
  await p.click('.auth-form button[type=submit]');
  await p.waitForSelector('.app .main-head', { timeout: 10000 });
  assert.equal(await p.locator('.auth').count(), 0, 'the sign-in screen is gone');
  assert.ok(await p.locator('.rail-brand svg .mark-lens').count() === 1, 'the rail shows the new mark');

  // phone: the same column, the figure smaller; everything still fits across the screen
  const q = await env.page(PHONE);
  await q.waitForSelector('.auth-form');
  await risen(q);
  const qMark = await box(q, '.auth-figure .auth-voices'); const qWord = await box(q, '.auth-word'); const qForm = await box(q, '.auth-form');
  assert.ok(qMark.h >= 90 && qMark.h <= 260, `the mark is drawn on a phone (${qMark.h}px)`);
  assert.ok(qWord.y >= qMark.bottom - 8 && qForm.y > qWord.bottom, 'mark, word, then form');
  assert.ok(qForm.x >= 16 && qForm.right <= PHONE.width - 16, 'the form keeps a margin');
  assert.ok(await q.locator('.auth-def').isVisible(), 'the definition is shown on a phone too');
  assert.ok(await noHScroll(q), 'no horizontal scroll on a phone');
  const submit = await box(q, '.auth-form button[type=submit]');
  assert.ok(submit.bottom <= PHONE.height, 'the submit button is on the first screen');

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log('w5 auth passed');
} finally {
  await env.close();
}
