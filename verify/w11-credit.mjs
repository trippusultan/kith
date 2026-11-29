// The maker's credit, in the real client: node verify/w11-credit.mjs <signin|menu>
// signin: the sign-in footer links to the maker's GitHub in a new tab. menu: the account menu row opens it.
import { start, assert, DESKTOP } from './w5-browser.mjs';

const HANDLE = 'trippusultan', URL_ = 'https://github.com/' + HANDLE;
const surface = process.argv[2];
assert.ok(['signin', 'menu'].includes(surface), 'usage: node verify/w11-credit.mjs <signin|menu>');
const env = await start();
try {
  if (surface === 'signin') {
    const p = await env.page(DESKTOP);
    await p.waitForSelector('.auth-foot');
    const links = await p.locator('.auth-foot a').evaluateAll((els) => els.map((a) => ({ text: a.textContent, href: a.href, target: a.target, rel: a.rel })));
    // control: the page is the sign-in page and the footer is measured at all
    assert.ok(await p.locator('.auth-form').count(), 'control: this is the sign-in page');
    const credit = links.find((l) => l.href === URL_);
    assert.ok(credit, `the footer links to ${URL_} (found ${JSON.stringify(links)})`);
    assert.equal(credit.text, '@' + HANDLE, 'the link reads the handle, spelled exactly');
    assert.match(await p.locator('.auth-foot').textContent(), new RegExp('made by @' + HANDLE), 'the footer says who made it');
    assert.equal(credit.target, '_blank', 'it opens in a new tab');
    assert.match(credit.rel, /noopener/, 'without handing the new tab this page');
    assert.ok(await p.locator('.auth-foot a').isVisible(), 'the link is visible');
    console.log('sign-in footer:', await p.locator('.auth-foot').textContent());
    console.log('sign-in credit check passed');
  } else {
    const u = (await env.call('POST', '/api/auth/register', { body: { username: 'w11_user', password: 'w11password1' } })).body;
    const p = await env.page(DESKTOP, { token: u.token });
    await p.waitForSelector('.app .main-head');
    await p.click('.me button[aria-label="Account menu"]');
    await p.waitForSelector('.menu');
    const rows = await p.locator('.menu .menu-item').evaluateAll((els) => els.map((el) => ({ t: el.textContent, icon: !!el.querySelector('svg.icon path[d]:not([d=""])') })));
    const row = rows.find((r) => r.t === 'Made by @' + HANDLE);
    assert.ok(row, `the account menu has the credit row (rows: ${rows.map((r) => r.t).join(', ')})`);
    assert.ok(row.icon, 'the row has an icon');
    assert.equal(rows[rows.length - 1].t, 'Log out', 'Log out stays last');
    // choosing it opens the maker's GitHub in a new tab; the request is answered locally so nothing leaves the machine
    await p.context().route('https://github.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>gh</title>' }));
    const [tab] = await Promise.all([p.context().waitForEvent('page'), p.locator('.menu .menu-item', { hasText: '@' + HANDLE }).click()]);
    await tab.waitForLoadState();
    assert.equal(tab.url(), URL_, 'the new tab is the maker\'s GitHub');
    assert.equal(await tab.evaluate(() => window.opener), null, 'the new tab has no opener');
    assert.equal(await p.locator('.menu').count(), 0, 'the menu closes');
    console.log('account menu row:', row.t, '->', tab.url());
    console.log('menu credit check passed');
  }
  assert.deepEqual(env.errors, [], 'no page errors');
} finally {
  await env.close();
}
