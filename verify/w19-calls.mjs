// Calls in DMs in the real client: node verify/w19-calls.mjs
// Alice presses Call in her DM with Bob; Bob, looking at a space, gets a ring card, declines, gets rung again and
// joins from the card. Both see "In call" in the DM header, the voice bar names the DM and has no camera buttons,
// and audio flows both ways over WebRTC. When Alice hangs up and Bob leaves, the call ends for both.
import { start, assert, settle, DESKTOP, PHONE, noHScroll } from './w5-browser.mjs';

const env = await start({ browserArgs: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
const { call } = env;
const reg = async (name) => (await call('POST', '/api/auth/register', { body: { username: name, password: 'w19password-' + name } })).body;
const ready = async (p) => { await p.waitForSelector('.app .composer-input'); await settle(p); };
const grant = async (p) => p.context().grantPermissions(['microphone']);

try {
  const alice = await reg('alice'); const bob = await reg('bob');
  const porch = (await call('POST', '/api/guilds', { token: alice.token, body: { name: 'Porch' } })).body;
  const inv = await call('POST', `/api/guilds/${porch.id}/invites`, { token: alice.token });
  await call('POST', `/api/invites/${inv.body.code}`, { token: bob.token });
  const dm = (await call('POST', '/api/dms', { token: alice.token, body: { user_id: bob.user.id } })).body;
  await call('POST', `/api/channels/${dm.id}/messages`, { token: alice.token, body: { content: 'free for a call?' } });

  const a = await env.page(DESKTOP, { token: alice.token }); await grant(a); await ready(a);
  const b = await env.page(DESKTOP, { token: bob.token }); await grant(b); await ready(b);

  // ---- alice calls from the DM header ----
  await a.click('.rail button[title="Direct messages"]');
  await a.locator('.side', { hasText: 'bob' }).locator('button, a', { hasText: 'bob' }).first().click();
  await a.waitForSelector('button[data-action="call"]');
  await a.click('button[data-action="call"]');
  await a.waitForSelector('.voice-bar');
  assert.ok((await a.locator('.voice-bar .voice-where').textContent()).includes('bob'), 'the bar names the DM');
  assert.equal(await a.locator('.voice-bar button', { hasText: 'Camera on' }).count(), 0, 'DM calls are voice only');
  await a.waitForSelector('.call-chip');
  assert.equal(await a.locator('button[data-action="call"]').count(), 0, 'no Call button while you are in the call');

  // ---- bob is rung wherever he is ----
  await b.waitForSelector('.call-ring');
  assert.ok((await b.locator('.call-ring').textContent()).includes('alice'), 'the card names the caller');
  await b.locator('.call-ring button', { hasText: 'Decline' }).click();
  await b.waitForSelector('.call-ring', { state: 'detached' });
  await call('POST', `/api/channels/${dm.id}/call/ring`, { token: alice.token });
  await b.waitForSelector('.call-ring');
  await b.locator('.call-ring button', { hasText: 'Join' }).click();
  await b.waitForSelector('.call-ring', { state: 'detached' });
  await b.waitForSelector('.voice-bar');
  await b.waitForFunction(() => document.querySelector('.call-chip.on')?.textContent.includes('alice'));
  await a.waitForFunction(() => document.querySelector('.call-chip.on')?.textContent.includes('bob'));

  // ---- audio flows: each side receives a live remote track ----
  const hearing = (p) => p.waitForFunction(() => [...document.querySelectorAll('audio')].some((el) => el.srcObject?.getAudioTracks?.().some((t) => t.readyState === 'live')), null, { timeout: 15000 });
  await hearing(a); await hearing(b);

  // ---- hanging up ----
  await a.locator('.voice-bar button', { hasText: 'Leave' }).click();
  await a.waitForSelector('.voice-bar', { state: 'detached' });
  await a.waitForFunction(() => !document.querySelector('.call-chip.on') && document.querySelector('.call-chip'), null, { timeout: 5000 });
  assert.ok((await a.locator('.call-chip').textContent()).includes('bob'), 'alice sees bob still in the call and can rejoin');
  await b.locator('.voice-bar button', { hasText: 'Leave' }).click();
  await a.waitForFunction(() => !document.querySelector('.call-chip'));
  await b.waitForFunction(() => !document.querySelector('.call-chip'));
  await a.waitForSelector('button[data-action="call"]');

  // ---- taken out of a group DM mid-call: the call ends on that side ----
  const carol = await reg('carol');
  await call('POST', `/api/invites/${inv.body.code}`, { token: carol.token });
  const group = (await call('POST', '/api/dms', { token: alice.token, body: { user_ids: [bob.user.id, carol.user.id] } })).body;
  assert.ok(group?.id, 'group made: ' + JSON.stringify(group));
  await call('POST', `/api/channels/${group.id}/messages`, { token: alice.token, body: { content: 'group call later?' } });
  await b.click('.rail button[title="Direct messages"]');
  await b.click(`.dm-item[data-channel-id="${group.id}"]`);
  await b.waitForSelector('button[data-action="call"]');
  await b.click('button[data-action="call"]');
  await b.waitForSelector('.voice-bar');
  assert.equal((await call('DELETE', `/api/dms/${group.id}/recipients/${bob.user.id}`, { token: alice.token })).status, 204);
  await b.waitForSelector('.voice-bar', { state: 'detached', timeout: 5000 });
  await b.waitForFunction(() => !document.querySelector('.call-chip'));

  // ---- the ring card fits a phone ----
  const ph = await env.page(PHONE, { token: bob.token, touch: true }); await grant(ph); await ready(ph);
  const op = await fetch(`${env.base}/gateway/ops`, { method: 'POST', headers: { authorization: 'Bearer ' + alice.token, 'content-type': 'application/json' }, body: JSON.stringify({ op: 4, d: { channel_id: dm.id } }) });
  assert.ok(op.status < 300);
  await ph.waitForSelector('.call-ring');
  assert.ok(await noHScroll(ph), 'no sideways scroll on a phone');
  const box = await ph.locator('.call-ring').boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 390, 'the card stays on screen');
  if (process.env.SHOT) { await ph.waitForTimeout(400); await ph.screenshot({ path: process.env.SHOT + '/ring-phone.png' }); await b.screenshot({ path: process.env.SHOT + '/call-desktop.png' }); }

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log('w19 calls passed');
} finally {
  await env.close();
}
