import test from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../../client/api.js';

function harness(status = 200, body = { ok: true }, raw) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    return new Response(status === 204 ? null : raw ?? JSON.stringify(body), { status });
  };
  const api = createApi({ baseUrl: 'http://h', fetch, getToken: () => 'T' });
  return { api, calls };
}

test('sends auth only on protected calls and JSON only with a body', async () => {
  const { api, calls } = harness();
  await api.login('al', 'pw');
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  await api.me();
  assert.equal(calls[1].init.headers.Authorization, 'Bearer T');
  assert.equal(calls[1].init.headers['Content-Type'], undefined);
  assert.equal(calls[1].init.body, undefined);
});

test('listMessages omits unset params and keeps set ones', async () => {
  const { api, calls } = harness();
  await api.listMessages('9', {});
  await api.listMessages('9');
  await api.listMessages('9', { before: '42', limit: 25 });
  assert.equal(calls[0].url, 'http://h/api/channels/9/messages');
  assert.equal(calls[1].url, 'http://h/api/channels/9/messages');
  assert.equal(new URL(calls[2].url).searchParams.get('before'), '42');
  assert.equal(new URL(calls[2].url).searchParams.get('limit'), '25');
});

test('204 resolves to null', async () => {
  const { api } = harness(204);
  assert.equal(await api.deleteMessage('1', '2'), null);
});

test('errors carry status, error code and message', async () => {
  const { api } = harness(409, { error: 'username_taken', message: 'taken' });
  await assert.rejects(api.register('a', 'b'), (e) => e instanceof Error && e.status === 409 && e.error === 'username_taken' && e.message === 'taken');
});

test('non-JSON error bodies still reject with a status', async () => {
  const { api } = harness(502, null, '<html>bad gateway</html>');
  await assert.rejects(api.me(), (e) => e.status === 502 && e.error === 'http_502');
});

test('setPresence posts op 3 to the gateway ops endpoint', async () => {
  const { api, calls } = harness(204);
  await api.setPresence('dnd');
  assert.equal(calls[0].url, 'http://h/gateway/ops');
  assert.deepEqual(JSON.parse(calls[0].init.body), { op: 3, d: { status: 'dnd' } });
});

test('path segments are encoded', async () => {
  const { api, calls } = harness();
  await api.joinInvite('a/b c');
  assert.equal(calls[0].url, 'http://h/api/invites/a%2Fb%20c');
});

test('logout and generic request', async () => {
  const { api, calls } = harness(204);
  await api.logout();
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].url, 'http://h/api/auth/logout');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer T');
  await api.request('put', '/api/channels/1/pins/2');
  assert.equal(calls[1].init.method, 'PUT');
  assert.equal(calls[1].init.body, undefined);
  await api.request('POST', '/api/x', { a: 1 });
  assert.deepEqual(JSON.parse(calls[2].init.body), { a: 1 });
});

test('createChannel sends type only when given; sendMessage merges extra after content; listMessages passes after and around', async () => {
  const { api, calls } = harness();
  await api.createChannel('7', 'c');
  await api.createChannel('7', 'c', 'voice');
  await api.sendMessage('9', 'hi', { reply_to_id: '5', attachment_ids: [] });
  await api.sendMessage('9', 'hi');
  await api.listMessages('9', { around: '42', after: '40', limit: 10 });
  assert.deepEqual(JSON.parse(calls[0].init.body), { name: 'c' });
  assert.deepEqual(JSON.parse(calls[1].init.body), { name: 'c', type: 'voice' });
  assert.deepEqual(JSON.parse(calls[2].init.body), { content: 'hi', reply_to_id: '5', attachment_ids: [] });
  assert.deepEqual(JSON.parse(calls[3].init.body), { content: 'hi' });
  const q = new URL(calls[4].url).searchParams;
  assert.equal(q.get('around'), '42');
  assert.equal(q.get('after'), '40');
  assert.equal(q.get('before'), null);
});

test('429 errors expose retry_after and the parsed body', async () => {
  const { api } = harness(429, { error: 'rate_limited', message: 'slow', retry_after: 3 });
  await assert.rejects(api.sendMessage('1', 'x'), (e) => e.status === 429 && e.retry_after === 3 && e.data.error === 'rate_limited');
});
