// Scheduled messages in the real client: node verify/w21-scheduled.mjs
// Alice writes a message, schedules it from the composer's clock, sees a chip over the composer and the list under the
// header's clock, edits it there and sends it now; Bob never sees it until then. A second one is deleted. Bob's own
// scheduled message fails when he loses the right to send, and his client tells him why. The list fits a phone.
import { start, assert, settle, DESKTOP, PHONE, noHScroll } from './w5-browser.mjs';

const env = await start({ config: { ratelimit: { enabled: false }, scheduled: { minLeadSeconds: 0, sweepMs: 200 } } });
const { call } = env;
const reg = async (name) => (await call('POST', '/api/auth/register', { body: { username: name, password: 'w21password-' + name } })).body;
const toGuild = async (p, name) => { await p.locator(`.rail button[title="${name}"]`).click(); await p.waitForFunction((n) => document.querySelector('.guild-name')?.textContent.includes(n), name); await settle(p); };
const ready = async (p) => { await p.waitForSelector('.app .composer-input'); };
const chip = (p) => p.locator('.composer-tray .sch-chip');
const headerClock = (p) => p.locator('.main-head button[data-action="scheduled"]');
const bodies = (p) => p.locator('.messages').innerText();

try {
  const alice = await reg('alice'); const bob = await reg('bob');
  const porch = (await call('POST', '/api/guilds', { token: alice.token, body: { name: 'Porch' } })).body;
  const inv = await call('POST', `/api/guilds/${porch.id}/invites`, { token: alice.token });
  await call('POST', `/api/invites/${inv.body.code}`, { token: bob.token });
  const [general] = (await call('GET', `/api/guilds/${porch.id}/channels`, { token: alice.token })).body;

  const a = await env.page(DESKTOP, { token: alice.token }); await ready(a); await toGuild(a, 'Porch');
  const b = await env.page(DESKTOP, { token: bob.token }); await ready(b); await toGuild(b, 'Porch');
  assert.equal(await headerClock(a).count(), 0, 'no header clock while nothing is scheduled');
  assert.equal(await chip(a).isVisible(), false, 'and no chip');

  // ---- schedule from the composer: the dialog takes what was typed ----
  await a.fill('.composer-input', 'dinner at six');
  await a.click('.composer-actions button[data-action="schedule"]');
  const dlg = a.locator('dialog.dlg[open]');
  await dlg.waitFor();
  assert.equal(await dlg.locator('textarea[name="content"]').inputValue(), 'dinner at six', 'the message comes from the composer');
  const when = dlg.locator('input[name="when"]');
  assert.equal(await when.getAttribute('type'), 'datetime-local');
  const defaultAt = Date.parse(await when.inputValue());
  assert.ok(defaultAt > Date.now() + 55 * 60000 && defaultAt < Date.now() + 66 * 60000, 'the default is about an hour from now');
  // an empty message is refused inside the dialog
  await dlg.locator('textarea[name="content"]').fill('');
  await dlg.locator('button[type="submit"]').click();
  await dlg.locator('.form-error', { hasText: 'Write the message' }).waitFor();
  await dlg.locator('textarea[name="content"]').fill('dinner at six');
  await dlg.locator('button[type="submit"]').click();
  await a.locator('dialog.dlg[open]').waitFor({ state: 'detached' });
  assert.equal(await a.inputValue('.composer-input'), '', 'the composer is cleared');
  await a.locator('.toast', { hasText: 'Scheduled for' }).first().waitFor();
  await chip(a).waitFor();
  assert.match(await chip(a).innerText(), /1 scheduled here/);
  await headerClock(a).waitFor();

  // ---- nobody else knows ----
  await settle(b);
  assert.equal(await chip(b).isVisible(), false, 'bob has no chip');
  assert.equal(await headerClock(b).count(), 0, 'or header clock');
  assert.ok(!(await bodies(b)).includes('dinner at six'), 'or message');

  // ---- the list: edit, then send now ----
  await headerClock(a).click();
  const item = a.locator('.panel-body .sch-item');
  await item.waitFor();
  assert.ok((await item.locator('.sch-where').innerText()).includes('Porch'), 'the list says where');
  assert.match(await item.locator('.sch-when').innerText(), /^(in \d+ min|today at|tomorrow at)/, 'and when');
  await item.locator('button', { hasText: 'Edit' }).click();
  await dlg.waitFor();
  await dlg.locator('textarea[name="content"]').fill('dinner at seven');
  await dlg.locator('button[type="submit"]').click();
  await a.locator('dialog.dlg[open]').waitFor({ state: 'detached' });
  await a.locator('.panel-body .sch-text', { hasText: 'dinner at seven' }).waitFor();
  assert.ok(!(await bodies(b)).includes('dinner at seven'), 'still unseen by bob');
  await item.locator('button', { hasText: 'Send now' }).click();
  await b.locator('.messages', { hasText: 'dinner at seven' }).waitFor();
  await a.locator('.messages', { hasText: 'dinner at seven' }).waitFor();
  await a.locator('.panel-body .sch-empty').waitFor();
  await chip(a).waitFor({ state: 'hidden' });
  await headerClock(a).waitFor({ state: 'detached' });

  // ---- one due a moment later arrives on its own, and the chip goes ----
  assert.equal((await call('POST', `/api/channels/${general.id}/scheduled`, { token: alice.token, body: { content: 'on its own', send_at: new Date(Date.now() + 2000).toISOString() } })).status, 201);
  await chip(a).waitFor();
  await b.locator('.messages', { hasText: 'on its own' }).waitFor({ timeout: 10000 });
  await chip(a).waitFor({ state: 'hidden' });
  await a.locator('.panel-body .sch-empty').waitFor();

  // ---- delete one ----
  await a.click('.composer-actions button[data-action="schedule"]');
  await dlg.locator('textarea[name="content"]').fill('never mind this one');
  await dlg.locator('button[type="submit"]').click();
  await a.locator('dialog.dlg[open]').waitFor({ state: 'detached' });
  if (!(await a.locator('.panel-body .sch-item').count())) await headerClock(a).click();
  await a.locator('.panel-body .sch-item', { hasText: 'never mind' }).locator('button', { hasText: 'Delete' }).click();
  await a.locator('.panel-body .sch-empty').waitFor();
  await chip(a).waitFor({ state: 'hidden' });

  // ---- deleting a channel takes its scheduled messages off the list too ----
  const scratch = (await call('POST', `/api/guilds/${porch.id}/channels`, { token: alice.token, body: { name: 'scratch' } })).body;
  assert.equal((await call('POST', `/api/channels/${scratch.id}/scheduled`, { token: alice.token, body: { content: 'into the void', send_at: new Date(Date.now() + 3600000).toISOString() } })).status, 201);
  await a.locator('.panel-body .sch-item', { hasText: 'into the void' }).waitFor();
  await headerClock(a).waitFor();
  assert.ok((await call('DELETE', `/api/channels/${scratch.id}`, { token: alice.token })).status < 300);
  await a.locator('.panel-body .sch-empty').waitFor();
  await headerClock(a).waitFor({ state: 'detached' });

  // ---- bob's fails when he can no longer send; he is told why ----
  const due = new Date(Date.now() + 1500).toISOString();
  assert.equal((await call('POST', `/api/channels/${general.id}/scheduled`, { token: bob.token, body: { content: 'bob was here', send_at: due } })).status, 201);
  await chip(b).waitFor();
  assert.equal((await call('PUT', `/api/channels/${general.id}/overwrites/${bob.user.id}`, { token: alice.token, body: { type: 'member', allow: [], deny: ['send_messages'] } })).status < 300, true);
  await b.locator('.toast', { hasText: 'A scheduled message was not sent' }).first().waitFor({ timeout: 10000 });
  await b.waitForFunction(() => document.querySelector('.sch-chip')?.classList.contains('failed'));
  assert.match(await chip(b).innerText(), /1 scheduled message not sent/);
  await chip(b).click();
  const failed = b.locator('.panel-body .sch-item.failed');
  await failed.waitFor();
  assert.ok((await failed.locator('.sch-failed').innerText()).trim().length > 0, 'the reason is shown');
  assert.equal(await failed.locator('button', { hasText: 'Reschedule' }).count(), 1, 'and it can be rescheduled');
  assert.ok(!(await bodies(a)).includes('bob was here'), 'nothing was posted');

  // ---- a phone: the list and the chip fit ----
  await b.setViewportSize(PHONE);
  await settle(b);
  assert.ok(await noHScroll(b), 'no sideways scroll on a phone');
  const itemBox = await failed.boundingBox();
  assert.ok(itemBox && itemBox.x >= 0 && itemBox.x + itemBox.width <= PHONE.width + 1, 'the item fits the width');
  for (const btn of await failed.locator('.sch-buttons button').all()) {
    const bb = await btn.boundingBox();
    assert.ok(bb.x >= 0 && bb.x + bb.width <= PHONE.width + 1, 'every button is on screen');
  }

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log('w21 all passed');
} finally {
  await env.close();
}
