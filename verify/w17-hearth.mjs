// Hearth in the real client: node verify/w17-hearth.mjs
// An admin makes a code on the Hearth page; another person redeems it there; the mark then shows beside their name in
// messages, the member list and the profile card (also for someone watching), the composer takes a 3000-character
// message the server keeps, and a custom emoji from another space draws in a message. The page fits a phone.
import { start, assert, settle, DESKTOP, PHONE, noHScroll } from './w5-browser.mjs';
import { PNG } from './features/_kit.mjs';

const CODE_RE = /^HEARTH-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/;
const env = await start({ config: { hearth: { admins: ['alice'] } } });
const { call } = env;

const reg = async (name) => (await call('POST', '/api/auth/register', { body: { username: name, password: 'w17password-' + name } })).body;
const join = async (gid, owner, member) => {
  const inv = await call('POST', `/api/guilds/${gid}/invites`, { token: owner.token });
  assert.equal((await call('POST', `/api/invites/${inv.body.code}`, { token: member.token })).status, 200);
};
const openHearth = async (p) => {
  await p.click('.me button[aria-label="Account menu"]');
  await p.waitForSelector('.menu');
  await p.locator('.menu .menu-item', { hasText: 'Hearth' }).click();
  await p.waitForSelector('.hearth-dlg .hearth-perks');
};
const closeDialog = async (p) => { await p.keyboard.press('Escape'); await p.waitForSelector('.hearth-dlg', { state: 'detached' }); };
const toGuild = async (p, name) => { await p.locator(`.rail button[title="${name}"]`).click(); await p.waitForFunction((n) => document.querySelector('.guild-name')?.textContent.includes(n), name); await settle(p); };

try {
  const alice = await reg('alice'); const bob = await reg('bob'); const carol = await reg('carol');
  const porch = (await call('POST', '/api/guilds', { token: alice.token, body: { name: 'Porch' } })).body;
  const kitchen = (await call('POST', '/api/guilds', { token: carol.token, body: { name: 'Kitchen' } })).body;
  await join(porch.id, alice, bob); await join(porch.id, alice, carol); await join(kitchen.id, carol, bob);
  const [general] = (await call('GET', `/api/guilds/${porch.id}/channels`, { token: alice.token })).body;
  const fd = new FormData(); fd.append('name', 'kithcat'); fd.append('file', new Blob([PNG], { type: 'image/png' }), 'cat.png');
  const up = await fetch(`${env.base}/api/guilds/${kitchen.id}/emojis`, { method: 'POST', headers: { authorization: 'Bearer ' + carol.token }, body: fd });
  assert.equal(up.status, 201, 'emoji made in Kitchen');
  await call('POST', `/api/channels/${general.id}/messages`, { token: alice.token, body: { content: 'welcome to the porch' } });

  // ---- the admin makes a code on the page ----
  const a = await env.page(DESKTOP, { token: alice.token });
  await a.waitForSelector('.app .composer-input');
  await openHearth(a);
  assert.equal(await a.locator('.hearth-perks tbody tr').count(), 5, 'five perks listed');
  assert.ok(await a.locator('.hearth-admin').isVisible(), 'an admin sees the admin section');
  await a.locator('.hearth-admin form button', { hasText: 'Make codes' }).click();
  await a.waitForSelector('.hearth-admin .hearth-codes:not(.hearth-recent) code');
  const code = (await a.locator('.hearth-admin .hearth-codes:not(.hearth-recent) code').first().textContent()).trim();
  assert.match(code, CODE_RE, 'the page shows the new code');
  await a.waitForFunction((c) => [...document.querySelectorAll('.hearth-recent code')].some((el) => el.textContent === c), code);
  await closeDialog(a);

  // ---- carol watches the porch ----
  const c = await env.page(DESKTOP, { token: carol.token });
  await c.waitForSelector('.app .composer-input');
  await toGuild(c, 'Porch');

  // ---- bob redeems it ----
  const b = await env.page(DESKTOP, { token: bob.token });
  await b.waitForSelector('.app .composer-input');
  await toGuild(b, 'Porch');
  await openHearth(b);
  assert.equal(await b.locator('.hearth-admin').count(), 0, 'no admin section for bob');
  assert.match(await b.locator('.hearth-state').textContent(), /not a member/);
  assert.equal(await b.locator('.me .hearth-badge, .member-list .hearth-badge').count(), 0, 'no mark before');
  await b.fill('#hearth-code-in', code.toLowerCase());
  await b.locator('.hearth-redeem button[type=submit]').click();
  await b.waitForFunction(() => /You are a Hearth member/.test(document.querySelector('.hearth-state')?.textContent || ''));
  assert.match(await b.locator('.hearth-sub').textContent(), /^Until \d/, 'the end date shows');
  await closeDialog(b);

  // ---- a long message ----
  assert.equal(await b.locator('.composer-input').evaluate((el) => el.maxLength), 4000, 'the composer takes 4000 characters');
  const longText = 'long note ' + 'k'.repeat(2990);
  await b.fill('.composer-input', longText);
  await b.keyboard.press('Enter');
  await b.waitForFunction(() => [...document.querySelectorAll('.msg-text')].some((el) => el.textContent.startsWith('long note kkk')));
  const msgs = (await call('GET', `/api/channels/${general.id}/messages?limit=10`, { token: alice.token })).body;
  assert.equal(msgs.find((m) => m.content.startsWith('long note'))?.content.length, 3000, 'the server kept all 3000 characters');

  // ---- emoji from Kitchen, used in Porch ----
  await b.fill('.composer-input', 'from the kitchen :kithcat:');
  await b.keyboard.press('Enter');
  const catSel = '.msg-text img.custom-emoji[alt=":kithcat:"]';
  await b.waitForSelector(catSel);
  assert.match(await b.locator(catSel).last().getAttribute('src'), /^\/api\/attachments\//, 'bob sees the emoji');
  await c.waitForSelector(catSel);
  assert.ok(await c.locator(catSel).last().evaluate((el) => el.complete && el.naturalWidth > 0), 'carol sees it load');

  // ---- the mark ----
  await settle(b); await settle(c);
  const authorBadge = (p) => p.locator('.msg-head .msg-author', { hasText: 'bob' }).locator('.hearth-badge');
  assert.ok(await authorBadge(b).count() > 0, 'bob sees the mark on his messages');
  assert.ok(await authorBadge(c).count() > 0, 'carol sees it too');
  const memberBadge = (p, who) => p.locator('.member-list li', { hasText: who }).locator('.hearth-badge');
  assert.equal(await memberBadge(c, 'bob').count(), 1, 'the member list marks bob for carol');
  assert.equal(await memberBadge(c, 'carol').count(), 0, 'and not carol');
  assert.equal(await c.locator('.msg-head .msg-author', { hasText: 'alice' }).locator('.hearth-badge').count(), 0, 'nor alice');
  await c.locator('.msg-head .msg-author', { hasText: 'bob' }).last().click();
  await c.waitForSelector('.pf-card .pf-name');
  assert.equal(await c.locator('.pf-card .pf-name .hearth-badge').count(), 1, 'the profile card shows the mark');
  assert.equal(await c.locator('.pf-card .pf-name .hearth-badge').getAttribute('aria-label'), 'Hearth member');

  // ---- the page on a phone ----
  const ph = await env.page(PHONE, { token: bob.token, touch: true });
  await ph.waitForSelector('.app .composer-input');
  await ph.click('.nav-toggle');
  await settle(ph);
  await ph.locator('.me button[aria-label="Account menu"]').click();
  await ph.waitForSelector('.menu');
  await ph.locator('.menu .menu-item', { hasText: 'Hearth' }).click();
  await ph.waitForSelector('.hearth-dlg .hearth-perks');
  await settle(ph);
  assert.ok(await noHScroll(ph), 'no sideways scroll on a phone');
  const fits = await ph.locator('.hearth-dlg').evaluate((el) => el.getBoundingClientRect().right <= window.innerWidth + 0.5);
  assert.ok(fits, 'the page fits the screen');

  assert.deepEqual(env.errors, [], 'no page errors');
  console.log('w17 hearth passed');
} finally {
  await env.close();
}
