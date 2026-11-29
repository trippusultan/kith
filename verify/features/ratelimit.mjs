// Acceptance check for FEATURES.md 3.6 (ratelimit).
// FEATURES.md does not name the config keys for the limits, so this check uses the documented defaults
// and only relies on the documented `enabled` switch.
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, sleep, world } from './_kit.mjs';

const dirs = [tmpDir('rl1'), tmpDir('rl2'), tmpDir('rl3')];
// A stand-in route with the attachment upload pattern, so the upload bucket can be tested without the uploads feature.
const stub = { name: 'stub', setup(api) { api.hooks.routes.push({ method: 'POST', pattern: '/api/channels/:id/attachments', opts: { raw: true }, handler: () => [204] }); } };
const apps = []; const worlds = [];
const raw = (base) => async (method, p, { token, body } = {}) => {
  const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json, headers: res.headers };
};
const limitedOk = (r) => r.status === 429 && r.body.error === 'rate_limited' && typeof r.body.message === 'string' && typeof r.body.retry_after === 'number' && r.body.retry_after > 0
  && Number(r.headers.get('retry-after')) > 0 && Math.abs(Number(r.headers.get('retry-after')) - r.body.retry_after) <= 1;
try {
  const app = createApp({ dbFile: ':memory:', dataDir: dirs[0], features: ['ratelimit', stub] }); apps.push(app);
  const w = await world(app); worlds.push(w);
  const hit = raw(w.base);
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave');

  // ---- per-IP: register 10 per minute ----
  let okCount = 4; let limited = null;
  for (let i = 0; i < 20 && !limited; i++) {
    const r = await hit('POST', '/api/auth/register', { body: { username: 'extra' + i, password: 'password-extra' + i } });
    if (r.status === 201) okCount++; else limited = r;
  }
  assert.equal(okCount, 10, 'exactly ten registrations from one address fit in a minute');
  assert.ok(limited && limitedOk(limited), 'the eleventh gets 429 rate_limited with retry_after and a retry-after header');
  assert.ok(limited.body.retry_after <= 60, 'the wait fits the one-minute window');
  assert.equal((await hit('GET', '/api/users/@me', { token: alice.token })).status, 200, 'the IP bucket does not limit authenticated routes');

  // ---- per-user: messages 5 per 5 s ----
  const g = await w.guild(alice, 'Busy', bob);
  const ch = g.general.id;
  const sent = [];
  for (let i = 0; i < 6; i++) sent.push(await hit('POST', `/api/channels/${ch}/messages`, { token: alice.token, body: { content: 'm' + i } }));
  assert.deepEqual(sent.map((r) => r.status), [201, 201, 201, 201, 201, 429], 'five messages pass, the sixth is limited');
  assert.ok(limitedOk(sent[5]), 'message limit response shape');
  assert.ok(sent[5].body.retry_after <= 5.01, 'message wait fits the 5 s window');
  assert.equal((await hit('POST', `/api/channels/${ch}/messages`, { token: bob.token, body: { content: 'bob is separate' } })).status, 201, 'buckets are per user');
  assert.equal((await hit('GET', `/api/channels/${ch}/messages`, { token: alice.token })).status, 200, 'reading is not a message send');
  await sleep(Math.ceil(sent[5].body.retry_after * 1000) + 400);
  assert.equal((await hit('POST', `/api/channels/${ch}/messages`, { token: alice.token, body: { content: 'after the wait' } })).status, 201, 'the bucket refills');

  // ---- per-user: uploads 10 per minute (stand-in route with the upload pattern) ----
  const ups = [];
  for (let i = 0; i < 11; i++) ups.push(await hit('POST', `/api/channels/${ch}/attachments`, { token: carol.token }));
  assert.deepEqual(ups.slice(0, 10).map((r) => r.status), Array(10).fill(204), 'ten uploads pass');
  assert.ok(limitedOk(ups[10]), 'the eleventh upload is limited');
  assert.equal((await hit('POST', `/api/channels/${ch}/attachments`, { token: bob.token })).status, 204, 'upload buckets are per user');

  // ---- per-user: everything else 120 per minute ----
  const burst = await Promise.all(Array.from({ length: 135 }, () => hit('GET', '/api/users/@me', { token: dave.token })));
  const ok = burst.filter((r) => r.status === 200).length; const lim = burst.filter((r) => r.status === 429);
  assert.ok(ok >= 120 && ok <= 123, `about 120 of 135 pass (got ${ok})`);
  assert.equal(ok + lim.length, 135, 'everything else is either served or limited');
  assert.ok(lim.length >= 12 && lim.every(limitedOk), 'the rest are 429 with the full error shape');
  assert.equal((await hit('GET', '/api/users/@me', { token: alice.token })).status, 200, 'another user is unaffected');

  // ---- login: per IP, 10 per minute ----
  const app2 = createApp({ dbFile: ':memory:', dataDir: dirs[1], features: ['ratelimit'] }); apps.push(app2);
  const w2 = await world(app2); worlds.push(w2); const hit2 = raw(w2.base);
  await w2.reg('zed');
  const logins = [];
  for (let i = 0; i < 12; i++) logins.push(await hit2('POST', '/api/auth/login', { body: { username: 'zed', password: 'password-zed' } }));
  const loginOk = logins.filter((r) => r.status === 200).length;
  assert.ok(loginOk >= 9 && loginOk <= 10, `ten sign-in attempts per minute per address (got ${loginOk})`);
  assert.ok(logins.filter((r) => r.status !== 200).every(limitedOk), 'excess logins are 429 rate_limited');
  assert.ok(logins.some((r) => r.status === 429), 'logins do get limited');

  // ---- enabled: false ----
  const app3 = createApp({ dbFile: ':memory:', dataDir: dirs[2], features: ['ratelimit', stub], config: { ratelimit: { enabled: false } } }); apps.push(app3);
  const w3 = await world(app3); worlds.push(w3); const hit3 = raw(w3.base);
  const users = []; for (let i = 0; i < 14; i++) users.push(await w3.reg('user' + i));
  assert.equal(users.length, 14, 'registrations are not limited when disabled');
  const g3 = await w3.guild(users[0], 'Free'); const sent3 = [];
  for (let i = 0; i < 12; i++) sent3.push((await hit3('POST', `/api/channels/${g3.general.id}/messages`, { token: users[0].token, body: { content: 'x' + i } })).status);
  assert.ok(sent3.every((s) => s === 201), 'no message limit when disabled');
  const burst3 = await Promise.all(Array.from({ length: 150 }, () => hit3('GET', '/api/users/@me', { token: users[1].token })));
  assert.ok(burst3.every((r) => r.status === 200), 'no general limit when disabled');
  const ups3 = []; for (let i = 0; i < 12; i++) ups3.push((await hit3('POST', `/api/channels/${g3.general.id}/attachments`, { token: users[2].token })).status);
  assert.ok(ups3.every((s) => s === 204), 'no upload limit when disabled');
  const logins3 = []; for (let i = 0; i < 12; i++) logins3.push((await hit3('POST', '/api/auth/login', { body: { username: 'user3', password: 'password-user3' } })).status);
  assert.ok(logins3.every((s) => s === 200), 'no login limit when disabled');

  console.log('ratelimit check passed');
} finally {
  for (const w of worlds) await w.closeStreams();
  for (const a of apps) a.close();
  for (const d of dirs) rmDir(d);
}
