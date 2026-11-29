import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createBus } from '../../server/bus.js';
import { openStore } from '../../server/store.js';
import { createAuth } from '../../server/auth.js';
import { createRestHandler } from '../../server/rest.js';

async function setup() {
  const store = openStore(':memory:');
  const bus = createBus();
  const seen = [];
  bus.on('dispatch', (p) => seen.push(p));
  const rest = createRestHandler({ store, auth: createAuth(store), bus });
  const server = http.createServer(async (req, res) => { if (!(await rest(req, res))) res.writeHead(404).end('x'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { token, body, raw, headers } = {}) => {
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    const res = await fetch(base + path, { method, headers: h, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const t = await res.text();
    return { status: res.status, type: res.headers.get('content-type'), body: t ? JSON.parse(t) : null };
  };
  const reg = async (username) => (await call('POST', '/api/auth/register', { body: { username, password: 'password123' } })).body;
  return { call, reg, seen, base, close() { server.close(); server.closeAllConnections(); store.close(); } };
}

test('errors are JSON with the right codes', async () => {
  const t = await setup();
  try {
    const a = await t.reg('alice');
    const r = await t.call('GET', '/api/users/@me');
    assert.deepEqual([r.status, r.body.error, r.type], [401, 'unauthorized', 'application/json']);
    assert.equal(typeof r.body.message, 'string');
    assert.equal((await t.call('GET', '/api/users/@me', { headers: { authorization: 'Basic abc' } })).status, 401);
    assert.equal((await t.call('GET', '/api/nope', { token: a.token })).body.error, 'not_found');
    assert.equal((await t.call('GET', '/api/nope')).status, 404);
    assert.equal((await t.call('DELETE', '/api/guilds', { token: a.token })).body.error, 'method_not_allowed');
    assert.equal((await t.call('GET', '/api/auth/login')).status, 405);
    assert.equal((await t.call('POST', '/api/auth/login', { raw: '[1]' })).body.error, 'invalid_json');
    assert.equal((await t.call('POST', '/api/auth/login', { raw: '{bad' })).body.error, 'invalid_json');
    assert.equal((await t.call('POST', '/api/guilds', { token: a.token, raw: JSON.stringify({ name: 'x'.repeat(70000) }) })).status, 413);
    assert.equal((await t.call('GET', '/api/guilds/%E0%A4%A', { token: a.token })).status, 404);
    assert.equal((await fetch(t.base + '/apix')).status, 404);
  } finally { t.close(); }
});

test('guild and channel flow with dispatches and privacy', async () => {
  const t = await setup();
  try {
    const a = await t.reg('alice'); const b = await t.reg('bob');
    const g = (await t.call('POST', '/api/guilds', { token: a.token, body: { name: ' G ' } })).body;
    assert.equal(g.name, 'G');
    assert.deepEqual(t.seen.at(-1).user_ids, [a.user.id]);
    assert.equal((await t.call('POST', '/api/guilds', { token: a.token, body: { name: 'x'.repeat(101) } })).body.error, 'invalid_name');
    assert.equal((await t.call('POST', '/api/guilds', { token: a.token, body: { name: 5 } })).status, 400);
    const ch = (await t.call('GET', `/api/guilds/${g.id}/channels`, { token: a.token })).body[0];
    for (const p of [`/api/guilds/${g.id}`, `/api/guilds/${g.id}/channels`, `/api/guilds/${g.id}/members`, `/api/channels/${ch.id}/messages`]) {
      assert.equal((await t.call('GET', p, { token: b.token })).status, 404, p);
    }
    assert.equal((await t.call('POST', `/api/channels/${ch.id}/typing`, { token: b.token })).status, 404);
    const inv = (await t.call('POST', `/api/guilds/${g.id}/invites`, { token: a.token })).body;
    assert.equal((await t.call('POST', `/api/invites/${inv.code}`, { token: b.token })).body.id, g.id);
    const pre = t.seen.length;
    await t.call('POST', `/api/invites/${inv.code}`, { token: b.token });
    assert.equal(t.seen.length, pre, 'idempotent join dispatches nothing');
    assert.equal((await t.call('POST', `/api/guilds/${g.id}/channels`, { token: b.token, body: { name: 'x' } })).status, 403);
    const c2 = (await t.call('POST', `/api/guilds/${g.id}/channels`, { token: a.token, body: { name: '  Big  Room ' } })).body;
    assert.equal(c2.name, 'big-room');
    assert.equal((await t.call('POST', `/api/guilds/${g.id}/channels`, { token: a.token, body: { name: '  ' } })).body.error, 'invalid_name');
  } finally { t.close(); }
});

test('messages: permissions, paging, edit, delete', async () => {
  const t = await setup();
  try {
    const a = await t.reg('alice'); const b = await t.reg('bob');
    const g = (await t.call('POST', '/api/guilds', { token: a.token, body: { name: 'G' } })).body;
    const g2 = (await t.call('POST', '/api/guilds', { token: a.token, body: { name: 'H' } })).body;
    const ch = (await t.call('GET', `/api/guilds/${g.id}/channels`, { token: a.token })).body[0];
    const ch2 = (await t.call('GET', `/api/guilds/${g2.id}/channels`, { token: a.token })).body[0];
    const code = (await t.call('POST', `/api/guilds/${g.id}/invites`, { token: a.token })).body.code;
    await t.call('POST', `/api/invites/${code}`, { token: b.token });
    const mb = (await t.call('POST', `/api/channels/${ch.id}/messages`, { token: b.token, body: { content: 'hi' } })).body;
    const ma = (await t.call('POST', `/api/channels/${ch.id}/messages`, { token: a.token, body: { content: 'yo' } })).body;
    assert.equal(t.seen.at(-1).t, 'MESSAGE_CREATE');
    assert.equal((await t.call('GET', `/api/channels/${ch.id}/messages?limit=abc`, { token: a.token })).body.error, 'invalid_query');
    assert.equal((await t.call('GET', `/api/channels/${ch.id}/messages?before=${ma.id}`, { token: a.token })).body.length, 1);
    // a message of another channel looks like it does not exist
    assert.equal((await t.call('PATCH', `/api/channels/${ch2.id}/messages/${mb.id}`, { token: a.token, body: { content: 'x' } })).status, 404);
    assert.equal((await t.call('PATCH', `/api/channels/${ch.id}/messages/${mb.id}`, { token: a.token, body: { content: 'x' } })).status, 403);
    assert.equal((await t.call('PATCH', `/api/channels/${ch.id}/messages/${mb.id}`, { token: b.token, body: { content: ' ' } })).body.error, 'invalid_content');
    assert.equal((await t.call('DELETE', `/api/channels/${ch.id}/messages/${ma.id}`, { token: b.token })).status, 403);
    assert.equal((await t.call('DELETE', `/api/channels/${ch.id}/messages/${mb.id}`, { token: a.token })).status, 204, 'owner may delete');
    assert.equal((await t.call('DELETE', `/api/channels/${ch.id}/messages/${ma.id}`, { token: a.token })).status, 204, 'author may delete');
    assert.equal((await t.call('DELETE', `/api/channels/${ch.id}/messages/${ma.id}`, { token: a.token })).status, 404);
    assert.equal(t.seen.at(-1).t, 'MESSAGE_DELETE');
    assert.deepEqual((await t.call('GET', `/api/channels/${ch.id}/messages`, { token: a.token })).body, []);
  } finally { t.close(); }
});
