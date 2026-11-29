// Message tags in the real client: node verify/w24-tags.mjs
// Alice tags two of bob's messages from their toolbars and sees the tags under them; the header's Tags panel lists her
// tags with counts and a tag's messages, Jump takes her to one from another channel, clicking a tag under a message
// opens it, Remove tag, Rename tag and Delete tag (which asks first) work. Bob sees none of her tags. It fits a phone.
import { start, assert, settle, DESKTOP, PHONE, noHScroll } from './w5-browser.mjs';

const env = await start({ config: { ratelimit: { enabled: false } } });
const { call } = env;
const reg = async (name) => (await call('POST', '/api/auth/register', { body: { username: name, password: 'w24password-' + name } })).body;
const toGuild = async (p, name) => { await p.locator(`.rail button[title="${name}"]`).click(); await p.waitForFunction((n) => document.querySelector('.guild-name')?.textContent.includes(n), name); await settle(p); };
const ready = async (p) => { await p.waitForSelector('.app .composer-input'); };
const tagsButton = (p) => p.locator('.main-head button[data-action="tags"]');
const msg = (p, text) => p.locator('.msg', { hasText: text });
const tagsUnder = async (p, text) => (await msg(p, text).locator('.tg-tag').allInnerTexts());
const chip = (p, name) => p.locator('.panel-body .tg-chip', { has: p.locator('.tg-chip-name', { hasText: new RegExp(`^#${name}$`) }) });
const items = (p) => p.locator('.panel-body .tg-item');

try {
  const alice = await reg('alice'); const bob = await reg('bob');
  const porch = (await call('POST', '/api/guilds', { token: alice.token, body: { name: 'Porch' } })).body;
  const inv = await call('POST', `/api/guilds/${porch.id}/invites`, { token: alice.token });
  await call('POST', `/api/invites/${inv.body.code}`, { token: bob.token });
  const [general] = (await call('GET', `/api/guilds/${porch.id}/channels`, { token: alice.token })).body;
  const other = (await call('POST', `/api/guilds/${porch.id}/channels`, { token: alice.token, body: { name: 'other' } })).body;
  const post = async (content) => (await call('POST', `/api/channels/${general.id}/messages`, { token: bob.token, body: { content } })).body;
  const soup = await post('the soup recipe: onions first');
  await post('the bread recipe: knead longer');

  const a = await env.page(DESKTOP, { token: alice.token }); await ready(a); await toGuild(a, 'Porch');
  assert.equal(await tagsButton(a).count(), 0, 'no Tags button while there are none');
  const dlg = a.locator('dialog.dlg[open]');

  // ---- tag from the message ----
  await msg(a, 'the soup recipe').hover();
  await msg(a, 'the soup recipe').locator('button[aria-label="Tag"]').click();
  await dlg.waitFor();
  await dlg.locator('input[name="tags"]').fill('Recipe, #todo');
  await dlg.locator('button[type="submit"]').click();
  await dlg.waitFor({ state: 'detached' });
  await msg(a, 'the soup recipe').locator('.tg-tag').first().waitFor();
  assert.deepEqual(await tagsUnder(a, 'the soup recipe'), ['#recipe', '#todo'], 'the tags show under the message, cleaned');

  await msg(a, 'the bread recipe').hover();
  await msg(a, 'the bread recipe').locator('button[aria-label="Tag"]').click();
  await dlg.waitFor();
  assert.ok((await dlg.innerText()).includes('Your tags: recipe, todo'), 'the dialog offers her tags');
  await dlg.locator('input[name="tags"]').fill('semi;colon');
  await dlg.locator('button[type="submit"]').click();
  await dlg.locator('.form-error', { hasText: 'semi;colon' }).waitFor();
  await dlg.locator('input[name="tags"]').fill('recipe');
  await dlg.locator('button[type="submit"]').click();
  await dlg.waitFor({ state: 'detached' });
  await msg(a, 'the bread recipe').locator('.tg-tag').first().waitFor();
  await msg(a, 'the soup recipe').hover();
  assert.equal(await msg(a, 'the soup recipe').locator('button[aria-label="Edit tags"]').count(), 1, 'a tagged message offers Edit tags');

  // ---- the panel: tags with counts, a tag's messages ----
  await tagsButton(a).waitFor();
  await tagsButton(a).click();
  await chip(a, 'recipe').waitFor();
  assert.equal(await chip(a, 'recipe').locator('.tg-chip-count').innerText(), '2');
  assert.equal(await chip(a, 'todo').locator('.tg-chip-count').innerText(), '1');
  await chip(a, 'recipe').click();
  await a.waitForFunction(() => document.querySelectorAll('.panel-body .tg-item').length === 2);
  assert.ok((await items(a).first().innerText()).includes('the bread recipe'), 'newest tagged first');
  assert.ok((await items(a).first().locator('.tg-where').innerText()).includes('Porch'), 'it says where');
  assert.ok((await items(a).first().locator('.tg-meta').innerText()).includes('bob'), 'and who wrote it');

  // ---- jump from another channel ----
  await tagsButton(a).click(); // close it
  await a.locator('.panel-body').waitFor({ state: 'detached' });
  await a.locator('.side').getByText('other', { exact: true }).first().click();
  await a.waitForFunction(() => document.querySelector('.main-head')?.textContent.includes('other'));
  await tagsButton(a).click();
  await chip(a, 'recipe').click();
  await items(a).filter({ hasText: 'the soup recipe' }).waitFor();
  await items(a).filter({ hasText: 'the soup recipe' }).locator('button', { hasText: 'Jump' }).click();
  await a.waitForFunction(() => document.querySelector('.main-head')?.textContent.includes('general'));
  await msg(a, 'the soup recipe').waitFor();
  await settle(a);
  const box = await msg(a, 'the soup recipe').boundingBox();
  assert.ok(box && box.y >= 0 && box.y < DESKTOP.height, 'jump shows the message');
  assert.equal(await a.locator('.panel-body').count(), 0, 'jump closed the panel');

  // ---- a tag under a message opens it; Remove tag ----
  await msg(a, 'the soup recipe').locator('.tg-tag', { hasText: '#todo' }).click();
  await a.waitForFunction(() => document.querySelector('.panel-body .tg-chip[aria-pressed="true"]')?.textContent.startsWith('#todo') && document.querySelectorAll('.panel-body .tg-item').length === 1);
  await items(a).first().locator('button', { hasText: 'Remove tag' }).click();
  await chip(a, 'todo').waitFor({ state: 'detached' });
  await a.locator('.panel-body .tg-empty', { hasText: 'Pick a tag' }).waitFor();
  assert.deepEqual(await tagsUnder(a, 'the soup recipe'), ['#recipe'], 'the tag came off the message');

  // ---- rename ----
  await chip(a, 'recipe').click();
  await a.locator('.panel-body .tg-tools button', { hasText: 'Rename tag' }).click();
  await dlg.locator('input[name="name"]').fill('Kitchen');
  await dlg.locator('button[type="submit"]').click();
  await dlg.waitFor({ state: 'detached' });
  await chip(a, 'kitchen').waitFor();
  assert.equal(await chip(a, 'kitchen').getAttribute('aria-pressed'), 'true', 'still picked');
  assert.equal(await chip(a, 'recipe').count(), 0, 'renamed');
  await a.waitForFunction(() => document.querySelectorAll('.panel-body .tg-item').length === 2);
  assert.deepEqual(await tagsUnder(a, 'the soup recipe'), ['#kitchen'], 'renamed under the message too');
  assert.deepEqual(await tagsUnder(a, 'the bread recipe'), ['#kitchen']);

  // ---- bob sees none of it ----
  const b = await env.page(DESKTOP, { token: bob.token }); await ready(b); await toGuild(b, 'Porch');
  await msg(b, 'the soup recipe').waitFor();
  assert.equal(await b.locator('.tg-tag').count(), 0, 'bob sees no tags on his messages');
  assert.equal(await tagsButton(b).count(), 0, 'and has no Tags button');
  // bob's own tag, on a message in a channel he then loses and gets back: his tags follow without a reload
  const note = (await call('POST', `/api/channels/${other.id}/messages`, { token: alice.token, body: { content: 'meeting notes' } })).body;
  assert.equal((await call('PUT', `/api/users/@me/tags/${other.id}/${note.id}`, { token: bob.token, body: { tags: ['meetings'] } })).status, 200);
  await tagsButton(b).waitFor();
  const overwrite = `/api/channels/${other.id}/overwrites/${bob.user.id}`;
  assert.ok((await call('PUT', overwrite, { token: alice.token, body: { type: 'member', allow: [], deny: ['view_channel'] } })).status < 300);
  await tagsButton(b).waitFor({ state: 'detached' });
  assert.ok((await call('DELETE', overwrite, { token: alice.token })).status < 300);
  await tagsButton(b).waitFor();
  await tagsButton(b).click();
  await chip(b, 'meetings').waitFor();
  assert.equal(await chip(b, 'meetings').locator('.tg-chip-count').innerText(), '1', 'back in sight, it counts again');
  await b.close();

  // ---- a phone ----
  await a.setViewportSize(PHONE);
  await settle(a);
  assert.ok(await noHScroll(a), 'no sideways scroll on a phone');
  for (const c of await a.locator('.panel-body .tg-chip').all()) {
    const bb = await c.boundingBox();
    assert.ok(bb && bb.x >= 0 && bb.x + bb.width <= PHONE.width + 1, 'every tag chip is on screen');
  }
  await a.setViewportSize(DESKTOP);
  await settle(a);

  // ---- delete: asks first, the messages stay ----
  if (!(await a.locator('.panel-body').count())) { await tagsButton(a).click(); await chip(a, 'kitchen').click(); }
  await a.locator('.panel-body .tg-tools button', { hasText: 'Delete tag' }).click();
  await dlg.waitFor();
  assert.ok((await dlg.innerText()).includes('The messages stay'), 'the question says the messages stay');
  await dlg.locator('button[type="submit"]').click();
  await dlg.waitFor({ state: 'detached' });
  await a.locator('.panel-body .tg-empty', { hasText: 'No tags yet' }).waitFor();
  await tagsButton(a).waitFor({ state: 'detached' });
  assert.equal(await a.locator('.msg .tg-tag').count(), 0, 'no tags left under messages');
  assert.equal(await msg(a, 'the soup recipe').count(), 1, 'the message is still there');
  const left = (await call('GET', '/api/users/@me/tags', { token: alice.token })).body;
  assert.deepEqual(left, [], 'and none on the server');
  assert.ok(soup.id, 'soup was posted');

  const refused = env.errors.filter((e) => /^http 400 \/api\/users\/@me\/tags\/\d+\/\d+$/.test(e));
  assert.equal(refused.length, 1, 'the one bad tag was refused by the server');
  assert.deepEqual(env.errors.filter((e) => !refused.includes(e)), [], 'no other page errors');
  console.log('w24 all passed');
} finally {
  await env.close();
}
