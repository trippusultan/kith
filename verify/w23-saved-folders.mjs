// Folders for saved messages in the real client: node verify/w23-saved-folders.mjs
// Alice opens Inbox > Saved, makes a folder, moves a saved message into it and sees the counts follow, filters by it,
// renames it, files another message into a folder made from the Move dialog, then deletes the first folder: its
// message is back under Unfiled, still saved. The folder bar fits a phone.
import { start, assert, settle, DESKTOP, PHONE, noHScroll } from './w5-browser.mjs';

const env = await start({ config: { ratelimit: { enabled: false } } });
const { call } = env;
const reg = async (name) => (await call('POST', '/api/auth/register', { body: { username: name, password: 'w23password-' + name } })).body;
const ready = async (p) => { await p.waitForSelector('.app .composer-input'); };
const chip = (p, name) => p.locator('.ib-folders .ib-folder', { has: p.locator('.ib-folder-name', { hasText: new RegExp(`^${name}$`) }) });
const count = async (p, name) => Number(await chip(p, name).locator('.ib-folder-count').innerText());
const entries = (p) => p.locator('.ib-body .ib-item');

try {
  const alice = await reg('alice'); const bob = await reg('bob');
  const porch = (await call('POST', '/api/guilds', { token: alice.token, body: { name: 'Porch' } })).body;
  const inv = await call('POST', `/api/guilds/${porch.id}/invites`, { token: alice.token });
  await call('POST', `/api/invites/${inv.body.code}`, { token: bob.token });
  const [general] = (await call('GET', `/api/guilds/${porch.id}/channels`, { token: alice.token })).body;
  const post = async (content) => (await call('POST', `/api/channels/${general.id}/messages`, { token: bob.token, body: { content } })).body;
  const soup = await post('the soup recipe: onions first');
  const bread = await post('the bread recipe: knead longer');
  for (const m of [soup, bread]) assert.equal((await call('PUT', `/api/users/@me/saved/${general.id}/${m.id}`, { token: alice.token })).status, 204);

  const a = await env.page(DESKTOP, { token: alice.token }); await ready(a);
  await a.click('button[data-action="inbox"]');
  await a.click('.ib-tab[data-tab="saved"]');
  await chip(a, 'All').waitFor();
  assert.equal(await count(a, 'All'), 2);
  assert.equal(await count(a, 'Unfiled'), 2);
  assert.equal(await chip(a, 'All').getAttribute('aria-pressed'), 'true', 'All is picked at first');

  // ---- a new folder ----
  const dlg = a.locator('dialog.dlg[open]');
  await a.click('.ib-folder-new');
  await dlg.locator('input[name="name"]').fill('Recipes');
  await dlg.locator('button[type="submit"]').click();
  await a.locator('dialog.dlg[open]').waitFor({ state: 'detached' });
  await chip(a, 'Recipes').waitFor();
  assert.equal(await chip(a, 'Recipes').getAttribute('aria-pressed'), 'true', 'the new folder is picked');
  assert.equal(await count(a, 'Recipes'), 0);
  await a.locator('.ib-body .ib-empty', { hasText: 'Nothing in this folder yet' }).waitFor();
  assert.equal(await a.locator('.ib-folder-tools button', { hasText: 'Rename' }).count(), 1, 'a folder can be renamed');

  // ---- move a message in; the counts follow ----
  await chip(a, 'All').click();
  await entries(a).filter({ hasText: 'the soup recipe' }).getByRole('button', { name: 'Move', exact: true }).click();
  await dlg.locator('select[name="folder"]').selectOption({ label: 'Recipes' });
  await dlg.locator('button[type="submit"]').click();
  await a.locator('dialog.dlg[open]').waitFor({ state: 'detached' });
  await a.waitForFunction(() => [...document.querySelectorAll('.ib-folder')].some((b) => b.textContent.startsWith('Recipes') && b.querySelector('.ib-folder-count')?.textContent === '1'));
  assert.equal(await count(a, 'Unfiled'), 1);
  assert.equal(await count(a, 'All'), 2);
  assert.equal(await entries(a).filter({ hasText: 'the soup recipe' }).locator('.ib-folder-tag', { hasText: 'Recipes' }).count(), 1, 'All shows where it is filed');

  // ---- the folder shows only its own ----
  await chip(a, 'Recipes').click();
  await a.waitForFunction(() => document.querySelectorAll('.ib-body .ib-item').length === 1);
  assert.ok((await entries(a).first().innerText()).includes('the soup recipe'));
  await chip(a, 'Unfiled').click();
  await a.waitForFunction(() => document.querySelectorAll('.ib-body .ib-item').length === 1);
  assert.ok((await entries(a).first().innerText()).includes('the bread recipe'));

  // ---- rename ----
  await chip(a, 'Recipes').click();
  await a.locator('.ib-folder-tools button', { hasText: 'Rename' }).click();
  await dlg.locator('input[name="name"]').fill('Kitchen');
  await dlg.locator('button[type="submit"]').click();
  await a.locator('dialog.dlg[open]').waitFor({ state: 'detached' });
  await chip(a, 'Kitchen').waitFor();
  assert.equal(await chip(a, 'Recipes').count(), 0, 'renamed');
  assert.equal(await chip(a, 'Kitchen').getAttribute('aria-pressed'), 'true', 'and still picked');

  // ---- a folder made from the Move dialog ----
  await chip(a, 'Unfiled').click();
  await entries(a).filter({ hasText: 'the bread recipe' }).getByRole('button', { name: 'Move', exact: true }).click();
  await dlg.locator('select[name="folder"]').selectOption({ label: 'New folder…' });
  await dlg.locator('button[type="submit"]').click();
  await dlg.locator('.form-error', { hasText: 'Name the new folder' }).waitFor();
  await dlg.locator('input[name="newName"]').fill('Later');
  await dlg.locator('button[type="submit"]').click();
  await a.locator('dialog.dlg[open]').waitFor({ state: 'detached' });
  await chip(a, 'Later').waitFor();
  await a.waitForFunction(() => [...document.querySelectorAll('.ib-folder')].some((b) => b.textContent.startsWith('Later') && b.querySelector('.ib-folder-count')?.textContent === '1'));
  assert.equal(await count(a, 'Unfiled'), 0);

  // ---- delete a folder: asks first, then its message is unfiled, still saved ----
  await chip(a, 'Kitchen').click();
  await a.locator('.ib-folder-tools button', { hasText: 'Delete folder' }).click();
  await dlg.waitFor();
  assert.ok((await dlg.innerText()).includes('stay saved'), 'the question says the messages stay saved');
  await dlg.locator('button[type="submit"]').click();
  await a.locator('dialog.dlg[open]').waitFor({ state: 'detached' });
  await chip(a, 'Kitchen').waitFor({ state: 'detached' });
  await a.waitForFunction(() => [...document.querySelectorAll('.ib-folder')].some((b) => b.textContent.startsWith('Unfiled') && b.querySelector('.ib-folder-count')?.textContent === '1'));
  assert.equal(await chip(a, 'All').getAttribute('aria-pressed'), 'true', 'back to All');
  assert.equal(await count(a, 'All'), 2, 'both still saved');
  const left = (await call('GET', '/api/users/@me/saved', { token: alice.token })).body;
  assert.equal(left.find((m) => m.id === soup.id)?.saved_folder_id, null, 'the soup is unfiled on the server too');

  // ---- a phone ----
  await a.setViewportSize(PHONE);
  await settle(a);
  assert.ok(await noHScroll(a), 'no sideways scroll on a phone');
  for (const b of await a.locator('.ib-folders .ib-folder').all()) {
    const bb = await b.boundingBox();
    assert.ok(bb && bb.x >= 0 && bb.x + bb.width <= PHONE.width + 1, 'every folder chip is on screen');
  }

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log('w23 all passed');
} finally {
  await env.close();
}
