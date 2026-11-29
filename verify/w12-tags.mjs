// Channel tags in the real client: node verify/w12-tags.mjs
// Typing # offers the space's channels; a picked or fully typed #name is sent as <#id> and drawn as a chip that opens the
// channel, for the sender and for another member. Code, unknown names and a word with # inside stay plain text.
import { start, assert, DESKTOP, settle } from './w5-browser.mjs';

const env = await start();
const { call } = env;
const reg = async (username) => (await call('POST', '/api/auth/register', { body: { username, password: 'w12password1' } })).body;
try {
  const mira = await reg('mira');
  const ana = await reg('anandi');
  const g = (await call('POST', '/api/guilds', { token: mira.token, body: { name: 'Northside Book Club' } })).body;
  const inv = (await call('POST', `/api/guilds/${g.id}/invites`, { token: mira.token, body: {} })).body;
  await call('POST', `/api/invites/${inv.code}`, { token: ana.token });
  const assets = (await call('POST', `/api/guilds/${g.id}/channels`, { token: mira.token, body: { name: '3d-assets' } })).body;
  const chat = (await call('POST', `/api/guilds/${g.id}/channels`, { token: mira.token, body: { name: 'general-chat' } })).body;
  await call('POST', `/api/guilds/${g.id}/channels`, { token: mira.token, body: { name: 'lounge', type: 'voice' } });
  const general = (await call('GET', `/api/guilds/${g.id}/channels`, { token: mira.token })).body.find((c) => c.name === 'general');

  const p = await env.page(DESKTOP, { token: mira.token });
  await p.waitForSelector('.app .main-head');
  await p.locator('.chan-item', { hasText: /^#?\s*general$/ }).first().click().catch(() => {});
  await p.waitForFunction(() => document.querySelector('.chan-title')?.textContent === 'general');
  const input = p.locator('.composer-input');
  const list = p.locator('#rt-ac-list');

  // control: a # inside a word opens nothing; a mention still lists members
  await input.click();
  await p.keyboard.type('a#b');
  await settle(p);
  assert.equal(await list.isVisible(), false, 'a#b is not a tag');
  await input.fill('');
  await p.keyboard.type('@an');
  await p.waitForSelector('#rt-ac-list:not([hidden])');
  assert.equal(await list.getAttribute('aria-label'), 'Mention a member', 'mentions still work');
  await input.fill('');

  // # lists channels: text channels of this space, not voice rooms
  await p.keyboard.type('#');
  await p.waitForSelector('#rt-ac-list:not([hidden])');
  assert.equal(await list.getAttribute('aria-label'), 'Tag a channel');
  assert.equal((await p.locator('.rt-ac-head').textContent()).trim(), 'channels');
  const all = await p.locator('.rt-ac-item .rt-ac-name').allTextContents();
  assert.deepEqual([...all].sort(), ['3d-assets', 'general', 'general-chat'], `every text channel, no voice room (got ${all})`);
  assert.equal(await p.locator('.rt-ac-item svg.icon').count(), 3, 'each with its glyph');
  await p.keyboard.type('3d');
  await p.waitForFunction(() => document.querySelectorAll('.rt-ac-item').length === 1);
  assert.equal(await p.locator('.rt-ac-item .rt-ac-name').textContent(), '3d-assets');
  await input.fill('');

  // pick one, type another in full, and leave code and an unknown name alone
  await p.keyboard.type('files in #3d');
  await p.waitForFunction(() => document.querySelector('.rt-ac-item.active .rt-ac-name')?.textContent === '3d-assets');
  await p.keyboard.press('Enter');
  assert.equal(await input.inputValue(), 'files in #3d-assets ', 'Enter picks the channel, it does not send');
  await p.keyboard.type('and notes in #general-chat, not `#general` or #nope');
  await settle(p);
  await p.keyboard.press('Enter');
  await p.waitForFunction(() => document.querySelectorAll('.msg-text .rt-channel').length >= 2);

  const stored = (await call('GET', `/api/channels/${general.id}/messages`, { token: mira.token })).body.find((m) => m.author.id === mira.user.id);
  assert.equal(stored.content, `files in <#${assets.id}> and notes in <#${chat.id}>, not \`#general\` or #nope`, 'sent as tags, the rest untouched');
  const chips = await p.locator('.msg-text .rt-channel').evaluateAll((els) => els.map((el) => ({ id: el.dataset.channelId, text: el.textContent, role: el.getAttribute('role'), icon: !!el.querySelector('svg.icon') })));
  assert.deepEqual(chips, [
    { id: assets.id, text: '3d-assets', role: 'link', icon: true },
    { id: chat.id, text: 'general-chat', role: 'link', icon: true },
  ]);
  assert.equal(await p.locator('.msg-text code').last().textContent(), '#general', 'code stays code');
  assert.match(await p.locator('.msg-text').last().textContent(), /or #nope$/, 'an unknown name stays text');

  // another member sees the same chips
  const q = await env.page(DESKTOP, { token: ana.token });
  await q.waitForSelector('.app .main-head');
  await q.locator('.rail button', { hasText: 'NB' }).first().click().catch(() => {});
  await q.locator('.chan-item', { hasText: /^#?\s*general$/ }).first().click().catch(() => {});
  await q.waitForFunction(() => document.querySelectorAll('.msg-text .rt-channel').length === 2, null, { timeout: 15000 });
  assert.deepEqual(await q.locator('.msg-text .rt-channel').allTextContents(), ['3d-assets', 'general-chat']);
  await q.context().close();

  // a chip opens its channel, by click and by keyboard
  await p.locator('.msg-text .rt-channel', { hasText: '3d-assets' }).click();
  await p.waitForFunction(() => document.querySelector('.chan-title')?.textContent === '3d-assets');
  await p.locator('.chan-item', { hasText: /^#?\s*general$/ }).first().click();
  await p.waitForFunction(() => document.querySelector('.chan-title')?.textContent === 'general');
  await p.waitForSelector('.msg-text .rt-channel');
  await p.locator('.msg-text .rt-channel', { hasText: 'general-chat' }).focus();
  await p.keyboard.press('Enter');
  await p.waitForFunction(() => document.querySelector('.chan-title')?.textContent === 'general-chat');

  // a tag of a channel this client does not know reads as #unknown, not as a raw id
  await call('POST', `/api/channels/${chat.id}/messages`, { token: ana.token, body: { content: 'see <#99999999>' } });
  await p.waitForSelector('.rt-channel.rt-gone');
  assert.equal(await p.locator('.rt-channel.rt-gone').textContent(), '#unknown');
  assert.equal(await p.locator('.rt-channel.rt-gone').getAttribute('role'), null, 'and it is not a link');

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log('chips:', chips.map((c) => '#' + c.text).join(', '), '| stored:', stored.content);
  console.log('w12 tags passed');
} finally {
  await env.close();
}
