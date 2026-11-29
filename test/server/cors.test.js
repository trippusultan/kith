import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../server/index.js';
import { resolveBase, joinApi } from '../../client/server.js';

const SITE = 'https://kith.web.app';
async function start(config) {
  const app = createApp({ dbFile: ':memory:', config });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

test('an allowed site gets preflight answers and readable responses', async (t) => {
  const { app, base } = await start({ corsOrigins: [SITE] });
  t.after(() => app.close());
  const pre = await fetch(base + '/api/users/@me', { method: 'OPTIONS', headers: { origin: SITE, 'access-control-request-method': 'PATCH', 'access-control-request-headers': 'authorization, content-type' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), SITE);
  assert.match(pre.headers.get('access-control-allow-methods'), /PATCH/);
  assert.match(pre.headers.get('access-control-allow-headers'), /authorization/);
  const reg = await fetch(base + '/api/auth/register', { method: 'POST', headers: { origin: SITE, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'cors_one', password: 'password-cors' }) });
  assert.equal(reg.status, 201);
  assert.equal(reg.headers.get('access-control-allow-origin'), SITE);
  assert.match(reg.headers.get('access-control-expose-headers'), /retry-after/);
  assert.match(reg.headers.get('vary'), /origin/i);
  const feats = await fetch(base + '/features.json', { headers: { origin: SITE } });
  assert.equal(feats.headers.get('access-control-allow-origin'), SITE, 'the feature list is readable too');
});

test('other sites and servers without the setting get no CORS headers', async (t) => {
  const { app, base } = await start({ corsOrigins: [SITE] });
  t.after(() => app.close());
  for (const origin of ['https://evil.example', 'https://kith.web.app.evil.example', 'http://kith.web.app']) {
    const r = await fetch(base + '/features.json', { headers: { origin } });
    assert.equal(r.headers.get('access-control-allow-origin'), null, origin);
    const pre = await fetch(base + '/api/users/@me', { method: 'OPTIONS', headers: { origin } });
    assert.notEqual(pre.status, 204, 'no preflight for ' + origin);
  }
  const plain = await start({});
  t.after(() => plain.app.close());
  const r = await fetch(plain.base + '/features.json', { headers: { origin: SITE } });
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  assert.equal(r.headers.get('vary'), null);
});

test('the client resolves server paths against the configured base only', () => {
  assert.equal(resolveBase('https://3000-abc.instabox.tech'), 'https://3000-abc.instabox.tech');
  assert.equal(resolveBase('https://3000-abc.instabox.tech/'), 'https://3000-abc.instabox.tech');
  assert.equal(resolveBase('http://localhost:4310'), 'http://localhost:4310');
  for (const bad of ['', 'http://evil.example', 'javascript:alert(1)', 'https://x.example/path', '//x.example', null]) assert.equal(resolveBase(bad), '', String(bad));
  const B = 'https://api.example';
  assert.equal(joinApi(B, '/api/attachments/1/a.png'), B + '/api/attachments/1/a.png');
  assert.equal(joinApi(B, '/gateway?token=t'), B + '/gateway?token=t');
  assert.equal(joinApi(B, '/gateway/ops'), B + '/gateway/ops');
  assert.equal(joinApi(B, '/features.json'), B + '/features.json');
  for (const keep of ['/features/x.js', '/style.css', '#invite=abc', 'blob:x', 'data:image/png;base64,x', 'https://other.example/api/x', '/apix', '/gatewayish']) assert.equal(joinApi(B, keep), keep, keep);
  assert.equal(joinApi('', '/api/x'), '/api/x', 'same origin leaves paths alone');
});
