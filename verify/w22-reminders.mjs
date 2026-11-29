// Message reminders in the real client: node verify/w22-reminders.mjs
// Alice sets a reminder from a message's toolbar, finds it under the header's Reminders, and when it comes due a card
// pops up with the message: Snooze puts it back, Jump takes her to the message from another channel, Done clears it.
// Change and Remove reminder work from the message. Bob, away when two came due, sees them on signing in, on a phone.
import { start, assert, settle, DESKTOP, PHONE, noHScroll } from './w5-browser.mjs';

const env = await start({ config: { ratelimit: { enabled: false }, reminders: { minLeadSeconds: 0, sweepMs: 200 } } });
const { call } = env;
const reg = async (name) => (await call('POST', '/api/auth/register', { body: { username: name, password: 'w22password-' + name } })).body;
const toGuild = async (p, name) => { await p.locator(`.rail button[title="${name}"]`).click(); await p.waitForFunction((n) => document.querySelector('.guild-name')?.textContent.includes(n), name); await settle(p); };
const ready = async (p) => { await p.waitForSelector('.app .composer-input'); };
const headerBell = (p) => p.locator('.main-head button[data-action="reminders"]');
const card = (p) => p.locator('.rm-card');
const soon = (ms) => new Date(Date.now() + ms).toISOString();

try {
  const alice = await reg('alice'); const bob = await reg('bob');
  const porch = (await call('POST', '/api/guilds', { token: alice.token, body: { name: 'Porch' } })).body;
  const inv = await call('POST', `/api/guilds/${porch.id}/invites`, { token: alice.token });
  await call('POST', `/api/invites/${inv.body.code}`, { token: bob.token });
  const [general] = (await call('GET', `/api/guilds/${porch.id}/channels`, { token: alice.token })).body;
  const other = (await call('POST', `/api/guilds/${porch.id}/channels`, { token: alice.token, body: { name: 'other' } })).body;
  const post = async (u, content) => (await call('POST', `/api/channels/${general.id}/messages`, { token: u.token, body: { content } })).body;
  const remind = (u, m, at) => call('PUT', `/api/users/@me/reminders/${general.id}/${m.id}`, { token: u.token, body: { remind_at: at } });
  const soup = await post(bob, 'bring the soup pot on friday');
  await post(bob, 'and something else');

  const a = await env.page(DESKTOP, { token: alice.token }); await ready(a); await toGuild(a, 'Porch');
  assert.equal(await headerBell(a).count(), 0, 'no Reminders button while there are none');

  // ---- set one from the message ----
  const msg = a.locator('.msg', { hasText: 'bring the soup pot' });
  await msg.hover();
  await msg.locator('button[aria-label="Remind me"]').click();
  const dlg = a.locator('dialog.dlg[open]');
  await dlg.waitFor();
  assert.equal(await dlg.locator('input[type="radio"]').count(), 5, 'five choices');
  assert.equal(await dlg.locator('input[type="datetime-local"]').count(), 1, 'and a date and time');
  await dlg.locator('label', { hasText: 'In 1 hour' }).click();
  await dlg.locator('button[type="submit"]').click();
  await a.locator('dialog.dlg[open]').waitFor({ state: 'detached' });
  await a.locator('.toast', { hasText: 'remind you' }).first().waitFor();
  await headerBell(a).waitFor();
  await headerBell(a).click();
  const item = a.locator('.panel-body .rm-item');
  await item.waitFor();
  assert.ok((await item.locator('.rm-where').innerText()).includes('Porch'), 'the list says where');
  assert.match(await item.locator('.rm-meta').innerText(), /bob · in (59|60) min/, 'who wrote it and when');
  assert.ok((await item.innerText()).includes('bring the soup pot'), 'and the message');

  // ---- it comes due: the card ----
  await remind(alice, soup, soon(1500));
  await card(a).waitFor({ timeout: 10000 });
  assert.ok((await card(a).innerText()).includes('bring the soup pot'), 'the card shows the message');
  for (const label of ['Jump', 'Snooze 1 h', 'Done']) assert.equal(await card(a).locator('button', { hasText: label }).count(), 1, label);
  await a.locator('.panel-body .rm-item.due .rm-due').waitFor();

  // ---- snooze ----
  await card(a).locator('button', { hasText: 'Snooze 1 h' }).click();
  await card(a).waitFor({ state: 'detached' });
  await a.locator('.panel-body .rm-item:not(.due)').waitFor();

  // ---- due again; jump from another channel ----
  await a.locator('.side', { hasText: 'other' }).getByText('other', { exact: true }).first().click();
  await a.waitForFunction(() => document.querySelector('.main-head')?.textContent.includes('other'));
  await remind(alice, soup, soon(1500));
  await card(a).waitFor({ timeout: 10000 });
  await card(a).locator('button', { hasText: 'Jump' }).click();
  await card(a).waitFor({ state: 'detached' });
  await a.waitForFunction(() => document.querySelector('.main-head')?.textContent.includes('general'));
  await a.locator('.msg', { hasText: 'bring the soup pot' }).waitFor();
  await settle(a);
  const box = await a.locator('.msg', { hasText: 'bring the soup pot' }).boundingBox();
  assert.ok(box && box.y >= 0 && box.y < DESKTOP.height, 'jump shows the message');

  // ---- done ----
  assert.equal(await a.locator('.panel-body').count(), 0, 'jump closed the list');
  await headerBell(a).click();
  await a.locator('.panel-body .rm-item button', { hasText: 'Done' }).click();
  await a.locator('.panel-body .rm-empty').waitFor();
  await headerBell(a).waitFor({ state: 'detached' });

  // ---- change and remove from the message ----
  await msg.hover();
  await msg.locator('button[aria-label="Remind me"]').click();
  await dlg.waitFor();
  await dlg.locator('label', { hasText: 'In 20 minutes' }).click();
  await dlg.locator('button[type="submit"]').click();
  await a.locator('dialog.dlg[open]').waitFor({ state: 'detached' });
  await headerBell(a).waitFor();
  await msg.hover();
  await msg.locator('button[aria-label="Change reminder"]').click();
  await dlg.waitFor();
  assert.ok(await dlg.locator('input[type="radio"][value="custom"]').isChecked(), 'changing starts from the set time');
  await dlg.locator('label', { hasText: 'In 3 hours' }).click();
  await dlg.locator('button[type="submit"]').click();
  await a.locator('dialog.dlg[open]').waitFor({ state: 'detached' });
  await a.locator('.panel-body .rm-meta', { hasText: 'today at' }).or(a.locator('.panel-body .rm-meta', { hasText: 'tomorrow at' })).first().waitFor();
  await msg.hover();
  await msg.locator('button[aria-label="Remove reminder"]').click();
  await headerBell(a).waitFor({ state: 'detached' });

  // ---- removed from a space: its reminders leave the list ----
  const shed = (await call('POST', '/api/guilds', { token: bob.token, body: { name: 'Shed' } })).body;
  const shedInv = await call('POST', `/api/guilds/${shed.id}/invites`, { token: bob.token });
  await call('POST', `/api/invites/${shedInv.body.code}`, { token: alice.token });
  const [shedGeneral] = (await call('GET', `/api/guilds/${shed.id}/channels`, { token: bob.token })).body;
  const tools = (await call('POST', `/api/channels/${shedGeneral.id}/messages`, { token: bob.token, body: { content: 'the tools are in the shed' } })).body;
  assert.equal((await call('PUT', `/api/users/@me/reminders/${shedGeneral.id}/${tools.id}`, { token: alice.token, body: { remind_at: soon(3600000) } })).status, 200);
  await headerBell(a).waitFor();
  if (!(await a.locator('.panel-body').count())) await headerBell(a).click(); // the list may still be open from before
  await a.locator('.panel-body .rm-item', { hasText: 'the tools are in the shed' }).waitFor();
  assert.ok((await call('DELETE', `/api/guilds/${shed.id}/members/${alice.user.id}`, { token: bob.token })).status < 300);
  await a.locator('.panel-body .rm-empty').waitFor();
  await headerBell(a).waitFor({ state: 'detached' });

  // ---- bob was away when two came due; on a phone he sees them on signing in ----
  const ladle = await post(alice, 'and the ladle');
  await remind(bob, soup, soon(400));
  await remind(bob, ladle, soon(500));
  await new Promise((r) => setTimeout(r, 1500));
  const b = await env.page(PHONE, { token: bob.token, touch: true }); await ready(b);
  await card(b).waitFor({ timeout: 10000 });
  assert.match(await card(b).innerText(), /2 reminders are due/);
  const cb = await card(b).boundingBox();
  assert.ok(cb.x >= 0 && cb.x + cb.width <= PHONE.width + 1 && cb.y >= 0 && cb.y + cb.height <= PHONE.height, 'the card fits a phone');
  await card(b).locator('button', { hasText: 'Open reminders' }).click();
  await b.locator('.panel-body .rm-item.due').nth(1).waitFor();
  await settle(b);
  assert.ok(await noHScroll(b), 'no sideways scroll on a phone');
  for (const btn of await b.locator('.panel-body .rm-item.due').first().locator('.rm-buttons button').all()) {
    const bb = await btn.boundingBox();
    assert.ok(bb && bb.x >= 0 && bb.x + bb.width <= PHONE.width + 1, 'every button is on screen');
  }
  // a fresh page load is a new visit: what is still due is shown again
  await b.reload(); await ready(b);
  await card(b).waitFor({ timeout: 5000 });
  await card(b).locator('.rm-card-close').click();
  await card(b).waitFor({ state: 'detached' });

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log('w22 all passed');
} finally {
  await env.close();
}
