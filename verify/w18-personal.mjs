// Notes, saved messages, the mentions inbox and voice status in the real client: node verify/w18-personal.mjs
// Bob saves a message and finds it under Inbox > Saved, sees a mention of him under Inbox > Mentions and jumps to it,
// writes a private note on Carol's card that survives a reload (and Carol never sees it); Alice sets a status on a
// voice channel Bob is in, Carol sees it appear and clear when Bob leaves. The inbox fits a phone.
import { start, assert, settle, DESKTOP, PHONE, noHScroll } from './w5-browser.mjs';

const env = await start({ config: { ratelimit: { enabled: false } } });
const { call } = env;
const reg = async (name) => (await call('POST', '/api/auth/register', { body: { username: name, password: 'w18password-' + name } })).body;
const join = async (gid, owner, member) => {
  const inv = await call('POST', `/api/guilds/${gid}/invites`, { token: owner.token });
  assert.equal((await call('POST', `/api/invites/${inv.body.code}`, { token: member.token })).status, 200);
};
const toGuild = async (p, name) => { await p.locator(`.rail button[title="${name}"]`).click(); await p.waitForFunction((n) => document.querySelector('.guild-name')?.textContent.includes(n), name); await settle(p); };
const ready = async (p) => { await p.waitForSelector('.app .composer-input'); };

try {
  const alice = await reg('alice'); const bob = await reg('bob'); const carol = await reg('carol');
  const porch = (await call('POST', '/api/guilds', { token: alice.token, body: { name: 'Porch' } })).body;
  await join(porch.id, alice, bob); await join(porch.id, alice, carol);
  const [general] = (await call('GET', `/api/guilds/${porch.id}/channels`, { token: alice.token })).body;
  const vc = (await call('POST', `/api/guilds/${porch.id}/channels`, { token: alice.token, body: { name: 'hangout', type: 'voice' } })).body;
  const post = (u, content) => call('POST', `/api/channels/${general.id}/messages`, { token: u.token, body: { content } });
  const recipe = (await post(alice, 'the soup recipe: onions first, then stock')).body;
  const ping = (await post(alice, 'hey @bob, dinner at six?')).body;
  for (let i = 0; i < 30; i++) await post(carol, `filler ${i}`); // pushes the mention out of view so Jump has to load it
  await post(carol, 'hello from carol');

  const b = await env.page(DESKTOP, { token: bob.token });
  await ready(b); await toGuild(b, 'Porch');

  // ---- save a message from its hover toolbar ----
  const lastCarol = b.locator('.msg', { hasText: 'hello from carol' });
  await lastCarol.hover();
  await lastCarol.locator('button[aria-label="Save message"]').click();
  await b.waitForFunction(() => true);
  await lastCarol.hover();
  await lastCarol.locator('button[aria-label="Remove from saved"]').waitFor();

  // ---- the inbox ----
  await b.click('button[data-action="inbox"]');
  await b.waitForSelector('.ib-tabs [data-tab="mentions"][aria-selected="true"]');
  await b.waitForSelector('.ib-item');
  assert.equal(await b.locator('.ib-item').count(), 1, 'one mention of bob');
  assert.ok((await b.locator('.ib-item .ib-text').textContent()).includes('dinner at six'), 'the mention shows its text');
  assert.ok((await b.locator('.ib-item .ib-where').textContent()).includes('Porch'), 'and where it was');
  await b.click('.ib-tab[data-tab="saved"]');
  await b.waitForFunction(() => document.querySelector('.ib-item .ib-text')?.textContent.includes('hello from carol'));
  assert.equal(await b.locator('.ib-item').count(), 1, 'one saved message');
  // saving another from the API updates the open list
  await call('PUT', `/api/users/@me/saved/${general.id}/${recipe.id}`, { token: bob.token });
  await b.waitForFunction(() => document.querySelectorAll('.ib-item').length === 2);
  await b.click('.ib-tab[data-tab="mentions"]');
  await b.waitForFunction(() => document.querySelector('.ib-item .ib-text')?.textContent.includes('dinner'));
  await b.locator('.ib-item button', { hasText: 'Jump' }).click();
  await b.waitForSelector(`.msg[data-id="${ping.id}"]`);
  assert.equal(await b.locator('.ib-tabs').count(), 0, 'jumping closes the inbox');

  // ---- a private note on carol's card ----
  await b.locator('.msg-author', { hasText: 'carol' }).last().click();
  await b.waitForSelector('.pf-card .nt-box');
  await b.fill('.pf-card .nt-box', 'lent her my ladder');
  await b.waitForFunction(() => document.querySelector('.pf-card .nt-status')?.textContent === 'saved');
  await b.keyboard.press('Escape');
  await b.keyboard.press('Escape');
  await b.reload(); await ready(b); await toGuild(b, 'Porch');
  await b.locator('.msg-author', { hasText: 'carol' }).last().click();
  await b.waitForSelector('.pf-card .nt-box');
  assert.equal(await b.inputValue('.pf-card .nt-box'), 'lent her my ladder', 'the note survives a reload');
  await b.keyboard.press('Escape');
  await b.locator('.msg-author', { hasText: 'bob' }).last().click().catch(() => {});

  const c = await env.page(DESKTOP, { token: carol.token });
  await ready(c); await toGuild(c, 'Porch');
  await c.locator('.msg-author', { hasText: 'carol' }).last().click();
  await c.waitForSelector('.pf-card .pf-name');
  assert.equal(await c.locator('.pf-card .nt-box').count(), 0, 'no note box on your own card');
  await c.keyboard.press('Escape');
  assert.deepEqual((await call('GET', '/api/users/@me/notes', { token: carol.token })).body, {}, 'carol never gets bob\'s note');

  // ---- voice channel status ----
  const a = await env.page(DESKTOP, { token: alice.token });
  await ready(a); await toGuild(a, 'Porch');
  const op = await fetch(`${env.base}/gateway/ops`, { method: 'POST', headers: { authorization: 'Bearer ' + bob.token, 'content-type': 'application/json' }, body: JSON.stringify({ op: 4, d: { channel_id: vc.id } }) });
  assert.ok(op.status < 300, 'bob is in the voice channel');
  await a.waitForSelector(`[data-channel-id="${vc.id}"] .voice-member`);
  await a.click(`[data-channel-id="${vc.id}"] .chan-more`);
  await a.locator('.menu .menu-item', { hasText: 'Set channel status' }).click();
  await a.waitForSelector('.dlg input, .dlg textarea');
  await a.locator('.dlg input').first().fill('board games night');
  await a.locator('.dlg button[type="submit"]').click();
  await c.waitForFunction((id) => document.querySelector(`[data-channel-id="${id}"] .voice-topic`)?.textContent === 'board games night', vc.id);
  await fetch(`${env.base}/gateway/ops`, { method: 'POST', headers: { authorization: 'Bearer ' + bob.token, 'content-type': 'application/json' }, body: JSON.stringify({ op: 4, d: { channel_id: null } }) });
  await c.waitForFunction((id) => !document.querySelector(`[data-channel-id="${id}"] .voice-topic`), vc.id);

  // ---- the inbox on a phone ----
  const ph = await env.page(PHONE, { token: bob.token, touch: true });
  await ready(ph);
  await ph.click('button[data-action="inbox"]');
  await ph.waitForSelector('.ib-item');
  assert.ok(await noHScroll(ph), 'no sideways scroll on a phone');

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log('w18 personal passed');
} finally {
  await env.close();
}
