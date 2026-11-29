// Video in DM calls in the real client: node verify/w20-dm-video.mjs
// Alice calls Bob, turns her camera on and shares her screen; Bob sees both in a stage under the DM's header, with his
// own tile as an avatar. Turning both off removes the stage. On a phone the stage fits and the composer stays on screen.
// A guild voice channel still shows a live camera tile (the tile grid is shared with the DM stage).
import { start, assert, settle, DESKTOP, PHONE, noHScroll } from './w5-browser.mjs';

const env = await start({ browserArgs: [
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
  '--auto-select-desktop-capture-source=Entire screen', '--enable-usermedia-screen-capturing',
] });
const { call } = env;
const reg = async (name) => (await call('POST', '/api/auth/register', { body: { username: name, password: 'w20password-' + name } })).body;
const ready = async (p) => { await p.waitForSelector('.app .composer-input'); await settle(p); };
const grant = async (p) => p.context().grantPermissions(['microphone', 'camera']);
// a <video> in the selector showing a live video track
const liveVideo = (p, sel, timeout = 15000) => p.waitForFunction((s) => [...document.querySelectorAll(s)].some((v) => v.srcObject?.getVideoTracks?.().some((t) => t.readyState === 'live')), sel, { timeout });
const barButton = (p, label) => p.locator('.voice-bar button', { hasText: label });

try {
  const alice = await reg('alice'); const bob = await reg('bob');
  const porch = (await call('POST', '/api/guilds', { token: alice.token, body: { name: 'Porch' } })).body;
  const inv = await call('POST', `/api/guilds/${porch.id}/invites`, { token: alice.token });
  await call('POST', `/api/invites/${inv.body.code}`, { token: bob.token });
  await call('POST', `/api/guilds/${porch.id}/channels`, { token: alice.token, body: { name: 'hangout', type: 'voice' } });
  // a space with no channels: selecting it leaves no channel picked, so no header decorators run
  const attic = (await call('POST', '/api/guilds', { token: bob.token, body: { name: 'Attic' } })).body;
  for (const c of (await call('GET', `/api/guilds/${attic.id}/channels`, { token: bob.token })).body) await call('DELETE', `/api/channels/${c.id}`, { token: bob.token });
  const dm = (await call('POST', '/api/dms', { token: alice.token, body: { user_id: bob.user.id } })).body;
  await call('POST', `/api/channels/${dm.id}/messages`, { token: alice.token, body: { content: 'show me the garden' } });

  const a = await env.page(DESKTOP, { token: alice.token }); await grant(a); await ready(a);
  const b = await env.page(DESKTOP, { token: bob.token }); await grant(b); await ready(b);
  // every offer alice sends: how many video sections it carries (turning video off and on must reuse them)
  let videoSections = 0;
  a.on('request', (req) => { if (!req.url().includes('/gateway/ops')) return; try { const d = JSON.parse(req.postData() || '{}'); if (d.op === 5 && d.d?.signal?.type === 'offer') videoSections = Math.max(videoSections, (d.d.signal.sdp.match(/^m=video/gm) || []).length); } catch { /* not json */ } });
  const openDm = async (p) => { await p.click('.rail button[title="Direct messages"]'); await p.click(`.dm-item[data-channel-id="${dm.id}"]`); };

  // ---- a call with both in it, looking at the DM ----
  await openDm(a);
  await a.click('button[data-action="call"]');
  await a.waitForSelector('.voice-bar');
  await openDm(b);
  await b.locator('.call-ring button', { hasText: 'Join' }).click();
  await b.waitForSelector('.voice-bar');
  await a.waitForFunction(() => document.querySelector('.call-chip.on')?.textContent.includes('bob'));
  assert.equal(await barButton(a, 'Camera on').count(), 1, 'the DM voice bar has the camera');
  assert.equal(await barButton(a, 'Share screen').count(), 1, 'and screen share');
  assert.equal(await b.locator('.call-stage:not([hidden])').count(), 0, 'no stage while nobody has video');

  // ---- alice's camera ----
  await barButton(a, 'Camera on').click();
  await barButton(a, 'Camera off').waitFor();
  await liveVideo(b, `.call-stage:not([hidden]) .vc-tile[data-voice-user="${alice.user.id}"] video`);
  assert.ok(await b.evaluate(() => document.querySelector('.call-stage')?.previousElementSibling?.classList.contains('main-head')), 'the stage sits under the DM header');
  const bobTile = b.locator(`.call-stage .vc-tile[data-voice-user="${bob.user.id}"]`);
  assert.equal(await bobTile.count(), 1, 'bob is in the stage too');
  assert.equal(await bobTile.locator('video').count(), 0, 'as an avatar, his camera being off');
  assert.ok((await b.locator(`.call-stage .vc-tile[data-voice-user="${alice.user.id}"]`).getAttribute('aria-label')).includes('alice'), 'tiles are named');
  await liveVideo(a, '.call-stage:not([hidden]) .vc-tile video'); // alice sees her own preview

  // ---- alice's screen ----
  await barButton(a, 'Share screen').click();
  await barButton(a, 'Stop sharing').waitFor();
  await b.waitForSelector('.call-stage .vc-tile.screen');
  await liveVideo(b, '.call-stage .vc-tile.screen video');

  // ---- a phone: the stage fits and the composer stays on screen ----
  await b.setViewportSize(PHONE);
  await settle(b);
  assert.ok(await noHScroll(b), 'no sideways scroll on a phone');
  const stageBox = await b.locator('.call-stage').boundingBox();
  assert.ok(stageBox.x >= 0 && stageBox.x + stageBox.width <= PHONE.width + 1, 'the stage fits the width');
  assert.ok(stageBox.height <= PHONE.height * 0.4, 'and leaves room for the messages');
  const composer = await b.locator('.composer').boundingBox();
  assert.ok(composer && composer.y + composer.height <= PHONE.height + 1, 'the composer stays on screen');
  await b.setViewportSize(DESKTOP);

  // ---- both off: the stage goes ----
  await barButton(a, 'Stop sharing').click();
  await barButton(a, 'Camera off').click();
  await b.waitForSelector('.call-stage', { state: 'hidden' });
  await a.waitForSelector('.call-stage', { state: 'hidden' });

  // ---- someone not looking at the DM sees no stage there ----
  await barButton(a, 'Camera on').click();
  await liveVideo(b, '.call-stage .vc-tile video');
  await b.click('.rail button[title="Attic"], .rail [aria-label="Attic"]');
  await b.waitForFunction(() => !document.querySelector('.call-stage') || document.querySelector('.call-stage').hidden || !document.querySelector('.call-stage').isConnected, null, { timeout: 5000 });
  await openDm(b);
  await liveVideo(b, '.call-stage:not([hidden]) .vc-tile video'); // and back in the DM it returns
  await b.click('.rail button[title="Porch"], .rail [aria-label="Porch"]');
  await b.waitForFunction(() => !document.querySelector('.call-stage') || document.querySelector('.call-stage').hidden);
  await barButton(a, 'Camera off').click();
  await a.locator('.voice-bar button', { hasText: 'Leave' }).click();
  await b.locator('.voice-bar button', { hasText: 'Leave' }).click();
  await a.waitForSelector('.voice-bar', { state: 'detached' });
  await b.waitForSelector('.voice-bar', { state: 'detached' });

  // ---- guild voice still shows a camera tile ----
  for (const p of [a, b]) {
    await p.click('.rail button[title="Porch"], .rail [aria-label="Porch"]');
    await p.locator('.side', { hasText: 'hangout' }).getByText('hangout', { exact: true }).first().click();
    await p.waitForSelector('.voice-bar');
  }
  await barButton(a, 'Camera on').click();
  await liveVideo(b, `.vc-view .vc-tile[data-voice-user="${alice.user.id}"] video`);
  assert.equal(await b.locator('.call-stage:not([hidden])').count(), 0, 'no DM stage in a guild channel');

  assert.ok(videoSections > 0 && videoSections <= 2, 'a camera and a screen share never need more than two video sections, however often they are turned on and off: ' + videoSections);
  assert.deepEqual(env.errors, [], 'no page errors');
  console.log('w20 dm video passed');
} finally {
  await env.close();
}
