// Contract check (web client). Checks files, syntax, the api.js and gateway.js contracts, and unsafe DOM sinks.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assert } from './lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'client');
const need = ['index.html', 'style.css', 'app.js', 'api.js', 'gateway.js'];
for (const f of need) assert.ok(fs.existsSync(path.join(dir, f)), 'missing client/' + f);
const allJs = fs.readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => path.join(dir, f));
for (const f of allJs) execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });

const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
assert.match(html, /<script[^>]+type=["']module["'][^>]+src=["']\.?\/?app\.js["']/, 'index.html must load app.js as a module');
assert.match(html, /href=["']\.?\/?style\.css["']/, 'index.html must link style.css');
assert.match(html, /Kith/, 'index.html must name the app Kith');
const app = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
assert.match(app, /from ['"]\.\/api\.js['"]/); assert.match(app, /from ['"]\.\/gateway\.js['"]/);
for (const file of allJs) {
  const f = path.relative(dir, file); const src = fs.readFileSync(file, 'utf8');
  assert.ok(!/\.innerHTML\s*\+?=\s*(?!\s*(''|""|``)\s*[;,)])/.test(src), f + ': innerHTML assignment with content is not allowed');
  assert.ok(!/insertAdjacentHTML|document\.write|outerHTML\s*=|\beval\(|new Function\(/.test(src), f + ': unsafe DOM/code sink');
}

// api.js
const { createApi } = await import(new URL('../client/api.js', import.meta.url));
const calls = [];
let next = { status: 200, body: { ok: true } };
const fakeFetch = async (url, init = {}) => {
  calls.push({ url, method: (init.method || 'GET').toUpperCase(), headers: Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v])), body: init.body ? JSON.parse(init.body) : undefined });
  const { status, body } = next;
  return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
};
const api = createApi({ baseUrl: 'http://h', fetch: fakeFetch, getToken: () => 'TOK' });
const expect = [
  ['register', ['al', 'pw123456'], 'POST', '/api/auth/register', { username: 'al', password: 'pw123456' }],
  ['login', ['al', 'pw123456'], 'POST', '/api/auth/login', { username: 'al', password: 'pw123456' }],
  ['me', [], 'GET', '/api/users/@me'],
  ['listGuilds', [], 'GET', '/api/guilds'],
  ['createGuild', ['G'], 'POST', '/api/guilds', { name: 'G' }],
  ['getGuild', ['7'], 'GET', '/api/guilds/7'],
  ['listChannels', ['7'], 'GET', '/api/guilds/7/channels'],
  ['createChannel', ['7', 'c'], 'POST', '/api/guilds/7/channels', { name: 'c' }],
  ['listMembers', ['7'], 'GET', '/api/guilds/7/members'],
  ['createInvite', ['7'], 'POST', '/api/guilds/7/invites'],
  ['joinInvite', ['abcDEF12'], 'POST', '/api/invites/abcDEF12'],
  ['sendMessage', ['9', 'hi'], 'POST', '/api/channels/9/messages', { content: 'hi' }],
  ['editMessage', ['9', '5', 'yo'], 'PATCH', '/api/channels/9/messages/5', { content: 'yo' }],
  ['deleteMessage', ['9', '5'], 'DELETE', '/api/channels/9/messages/5'],
  ['typing', ['9'], 'POST', '/api/channels/9/typing'],
  ['setPresence', ['idle'], 'POST', '/gateway/ops', { op: 3, d: { status: 'idle' } }],
];
for (const [name, args, method, p, body] of expect) {
  assert.equal(typeof api[name], 'function', 'api.' + name + ' missing');
  calls.length = 0; await api[name](...args);
  assert.equal(calls.length, 1, name + ' must make one request'); const c = calls[0];
  assert.equal(c.method, method, name + ' method'); assert.equal(c.url, 'http://h' + p, name + ' url');
  if (body) assert.deepEqual(c.body, body, name + ' body');
  if (!['register', 'login'].includes(name)) assert.equal(c.headers.authorization, 'Bearer TOK', name + ' auth header');
}
calls.length = 0; await api.listMessages('9', { before: '42', limit: 25 });
const u = new URL(calls[0].url); assert.equal(u.pathname, '/api/channels/9/messages'); assert.equal(u.searchParams.get('before'), '42'); assert.equal(u.searchParams.get('limit'), '25');
calls.length = 0; await api.listMessages('9', {}); assert.equal(new URL(calls[0].url).search, '', 'no empty query params');
next = { status: 204 }; assert.equal(await api.deleteMessage('9', '5'), null);
next = { status: 403, body: { error: 'forbidden', message: 'no' } };
await assert.rejects(api.createChannel('7', 'x'), (e) => e.status === 403 && e.error === 'forbidden');

// gateway.js
const { connectGateway } = await import(new URL('../client/gateway.js', import.meta.url));
class FakeES { constructor(url) { this.url = url; this.closed = false; FakeES.last = this; this.listeners = {}; }
  addEventListener(t, f) { (this.listeners[t] ||= []).push(f); } close() { this.closed = true; }
  emit(data) { const ev = { data: JSON.stringify(data) }; this.onmessage?.(ev); for (const f of this.listeners.message || []) f(ev); } }
const seen = []; let helloD = null;
const conn = connectGateway({ baseUrl: 'http://h', token: 'a b/c', EventSource: FakeES, onHello: (d) => { helloD = d; }, onDispatch: (t, d) => seen.push([t, d]) });
assert.equal(FakeES.last.url, 'http://h/gateway?token=' + encodeURIComponent('a b/c'));
FakeES.last.emit({ op: 10, d: { heartbeat_interval: 25000 }, s: 1 });
FakeES.last.emit({ op: 0, t: 'READY', d: { user: { id: '1' } }, s: 2 });
FakeES.last.emit({ op: 0, t: 'MESSAGE_CREATE', d: { id: 'm' }, s: 3 });
assert.deepEqual(helloD, { heartbeat_interval: 25000 });
assert.deepEqual(seen, [['READY', { user: { id: '1' } }], ['MESSAGE_CREATE', { id: 'm' }]]);
conn.close(); assert.equal(FakeES.last.closed, true);

console.log('client contract passed');
