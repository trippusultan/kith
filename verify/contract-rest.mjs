// Contract check (store, auth, REST). Prints "rest contract passed" only if every assertion holds.
import http from 'node:http';
import { assert, listen, client, tap, ISO } from './lib.mjs';
import { createBus } from '../server/bus.js';
import { openStore, newId } from '../server/store.js';
import { createAuth } from '../server/auth.js';
import { createRestHandler, HttpError } from '../server/rest.js';

const ids = Array.from({ length: 50 }, () => newId());
assert.ok(ids.every((x, i) => typeof x === 'string' && /^\d+$/.test(x) && (i === 0 || BigInt(x) > BigInt(ids[i - 1]))), 'newId must be increasing decimal strings');
assert.equal(new HttpError(418, 'teapot', 'x').status, 418);

const store = openStore(':memory:');
const bus = createBus(); const t = tap(bus);
const auth = createAuth(store);
const rest = createRestHandler({ store, auth, bus });
const server = http.createServer(async (req, res) => { if (!(await rest(req, res))) res.writeHead(404).end('fallthrough'); });
const base = await listen(server); const call = client(base);

try {
  // fallthrough for non-api paths
  assert.equal(await (await fetch(base + '/hello')).text(), 'fallthrough');

  // register / validation
  let r = await call('POST', '/api/auth/register', { body: { username: 'alice', password: 'correct horse' } });
  assert.equal(r.status, 201); assert.match(r.body.token, /^[A-Za-z0-9_-]{32,}$/); assert.deepEqual(Object.keys(r.body.user).sort(), ['id', 'username']);
  const alice = r.body;
  assert.equal((await call('POST', '/api/auth/register', { body: { username: 'ALICE', password: 'another pass' } })).body.error, 'username_taken');
  assert.equal((await call('POST', '/api/auth/register', { body: { username: 'a', password: 'longenough' } })).body.error, 'invalid_username');
  assert.equal((await call('POST', '/api/auth/register', { body: { username: 'bad name', password: 'longenough' } })).status, 400);
  assert.equal((await call('POST', '/api/auth/register', { body: { username: 'carol', password: 'short' } })).body.error, 'invalid_password');
  const bob = (await call('POST', '/api/auth/register', { body: { username: 'bob', password: 'hunter2hunter2' } })).body;

  // login
  r = await call('POST', '/api/auth/login', { body: { username: 'alice', password: 'correct horse' } });
  assert.equal(r.status, 200); assert.equal(r.body.user.id, alice.user.id); assert.notEqual(r.body.token, alice.token);
  r = await call('POST', '/api/auth/login', { body: { username: 'alice', password: 'wrong password' } });
  assert.equal(r.status, 401); assert.equal(r.body.error, 'invalid_credentials');
  assert.equal((await call('POST', '/api/auth/login', { body: { username: 'nobody', password: 'whatever1' } })).status, 401);
  assert.equal(auth.userFromToken('nope'), null);
  assert.equal(auth.userFromToken(alice.token).id, alice.user.id);

  // auth required
  assert.equal((await call('GET', '/api/users/@me')).status, 401);
  assert.equal((await call('GET', '/api/users/@me', { token: 'bogus' })).status, 401);
  assert.deepEqual((await call('GET', '/api/users/@me', { token: alice.token })).body, alice.user);

  // guilds
  assert.equal((await call('POST', '/api/guilds', { token: alice.token, body: { name: '   ' } })).body.error, 'invalid_name');
  t.clear();
  r = await call('POST', '/api/guilds', { token: alice.token, body: { name: ' Study Hall ' } });
  assert.equal(r.status, 201); const guild = r.body;
  assert.deepEqual(guild, { id: guild.id, name: 'Study Hall', owner_id: alice.user.id });
  let ev = t.take('GUILD_CREATE');
  assert.ok(ev && !ev.guild_id && ev.user_ids?.length === 1 && ev.user_ids[0] === alice.user.id, 'GUILD_CREATE to creator');
  assert.equal(ev.d.guild.id, guild.id); assert.equal(ev.d.channels[0].name, 'general'); assert.equal(ev.d.members[0].user.id, alice.user.id);
  assert.deepEqual((await call('GET', '/api/guilds', { token: alice.token })).body.map((g) => g.id), [guild.id]);
  assert.deepEqual((await call('GET', '/api/guilds', { token: bob.token })).body, []);
  assert.equal((await call('GET', `/api/guilds/${guild.id}`, { token: bob.token })).status, 404);
  assert.equal((await call('GET', `/api/guilds/${guild.id}`, { token: alice.token })).body.name, 'Study Hall');
  assert.equal((await call('GET', '/api/guilds/123', { token: alice.token })).status, 404);

  let channels = (await call('GET', `/api/guilds/${guild.id}/channels`, { token: alice.token })).body;
  assert.equal(channels.length, 1); assert.deepEqual(channels[0], { id: channels[0].id, guild_id: guild.id, name: 'general', position: 0, type: 'text', parent_id: null });
  const general = channels[0];
  assert.equal((await call('GET', `/api/guilds/${guild.id}/channels`, { token: bob.token })).status, 404);

  // invites
  r = await call('POST', `/api/guilds/${guild.id}/invites`, { token: alice.token });
  assert.equal(r.status, 201); assert.match(r.body.code, /^[A-Za-z0-9]{8,12}$/); assert.equal(r.body.guild_id, guild.id);
  const code = r.body.code;
  assert.equal((await call('POST', `/api/guilds/${guild.id}/invites`, { token: bob.token })).status, 404);
  assert.equal((await call('POST', '/api/invites/doesnotexist', { token: bob.token })).status, 404);
  t.clear();
  r = await call('POST', `/api/invites/${code}`, { token: bob.token });
  assert.equal(r.status, 200); assert.equal(r.body.id, guild.id);
  ev = t.take('GUILD_MEMBER_ADD'); assert.ok(ev && ev.guild_id === guild.id && ev.d.guild_id === guild.id && ev.d.member.user.id === bob.user.id, 'GUILD_MEMBER_ADD');
  assert.match(ev.d.member.joined_at, ISO);
  ev = t.take('GUILD_CREATE'); assert.ok(ev && ev.user_ids?.[0] === bob.user.id && ev.d.guild.id === guild.id, 'GUILD_CREATE to joiner');
  t.clear();
  assert.equal((await call('POST', `/api/invites/${code}`, { token: bob.token })).status, 200);
  assert.equal(t.take('GUILD_MEMBER_ADD'), null, 'joining twice must not dispatch again');
  const members = (await call('GET', `/api/guilds/${guild.id}/members`, { token: bob.token })).body;
  assert.deepEqual(members.map((m) => m.user.username), ['alice', 'bob']);

  // channels
  assert.equal((await call('POST', `/api/guilds/${guild.id}/channels`, { token: bob.token, body: { name: 'x' } })).status, 403);
  t.clear();
  r = await call('POST', `/api/guilds/${guild.id}/channels`, { token: alice.token, body: { name: 'Off Topic' } });
  assert.equal(r.status, 201); assert.equal(r.body.name, 'off-topic'); assert.equal(r.body.position, 1);
  ev = t.take('CHANNEL_CREATE'); assert.ok(ev && ev.guild_id === guild.id && ev.d.id === r.body.id);

  // messages
  t.clear();
  r = await call('POST', `/api/channels/${general.id}/messages`, { token: bob.token, body: { content: '  hello there  ' } });
  assert.equal(r.status, 201); const m1 = r.body;
  assert.equal(m1.content, 'hello there'); assert.equal(m1.channel_id, general.id); assert.equal(m1.guild_id, guild.id);
  assert.deepEqual(m1.author, bob.user); assert.match(m1.created_at, ISO); assert.equal(m1.edited_at, null);
  ev = t.take('MESSAGE_CREATE'); assert.ok(ev && ev.guild_id === guild.id && ev.d.id === m1.id);
  assert.equal((await call('POST', `/api/channels/${general.id}/messages`, { token: bob.token, body: { content: '   ' } })).body.error, 'invalid_content');
  assert.equal((await call('POST', `/api/channels/${general.id}/messages`, { token: bob.token, body: { content: 'x'.repeat(2001) } })).status, 400);
  const carol = (await call('POST', '/api/auth/register', { body: { username: 'carol', password: 'carolcarol' } })).body;
  assert.equal((await call('POST', `/api/channels/${general.id}/messages`, { token: carol.token, body: { content: 'hi' } })).status, 404);
  assert.equal((await call('GET', `/api/channels/${general.id}/messages`, { token: carol.token })).status, 404);
  const more = [];
  for (const c of ['two', 'three', 'four']) more.push((await call('POST', `/api/channels/${general.id}/messages`, { token: alice.token, body: { content: c } })).body);
  let list = (await call('GET', `/api/channels/${general.id}/messages`, { token: alice.token })).body;
  assert.deepEqual(list.map((m) => m.content), ['four', 'three', 'two', 'hello there']);
  list = (await call('GET', `/api/channels/${general.id}/messages?limit=2`, { token: alice.token })).body;
  assert.deepEqual(list.map((m) => m.content), ['four', 'three']);
  list = (await call('GET', `/api/channels/${general.id}/messages?before=${more[1].id}&limit=10`, { token: alice.token })).body;
  assert.deepEqual(list.map((m) => m.content), ['two', 'hello there']);

  // edit / delete
  assert.equal((await call('PATCH', `/api/channels/${general.id}/messages/${m1.id}`, { token: alice.token, body: { content: 'nope' } })).status, 403);
  t.clear();
  r = await call('PATCH', `/api/channels/${general.id}/messages/${m1.id}`, { token: bob.token, body: { content: 'hello (edited)' } });
  assert.equal(r.status, 200); assert.equal(r.body.content, 'hello (edited)'); assert.match(r.body.edited_at, ISO);
  assert.ok(t.take('MESSAGE_UPDATE')?.d.id === m1.id);
  assert.equal((await call('PATCH', `/api/channels/${general.id}/messages/999`, { token: bob.token, body: { content: 'x' } })).status, 404);
  assert.equal((await call('DELETE', `/api/channels/${general.id}/messages/${more[0].id}`, { token: bob.token })).status, 403);
  t.clear();
  r = await call('DELETE', `/api/channels/${general.id}/messages/${m1.id}`, { token: alice.token });
  assert.equal(r.status, 204);
  ev = t.take('MESSAGE_DELETE'); assert.deepEqual(ev.d, { id: m1.id, channel_id: general.id, guild_id: guild.id }); assert.equal(ev.guild_id, guild.id);
  assert.equal((await call('GET', `/api/channels/${general.id}/messages`, { token: alice.token })).body.length, 3);

  // typing
  t.clear();
  assert.equal((await call('POST', `/api/channels/${general.id}/typing`, { token: bob.token })).status, 204);
  ev = t.take('TYPING_START'); assert.ok(ev && ev.guild_id === guild.id && ev.d.user_id === bob.user.id && ev.d.channel_id === general.id && typeof ev.d.timestamp === 'number');

  // routing errors and limits
  assert.equal((await call('GET', '/api/nope', { token: alice.token })).body.error, 'not_found');
  assert.equal((await call('PUT', '/api/guilds', { token: alice.token, body: {} })).body.error, 'method_not_allowed');
  assert.equal((await call('POST', '/api/guilds', { token: alice.token, raw: '{"name":"' + 'x'.repeat(70000) + '"}' })).status, 413);
  assert.equal((await call('POST', '/api/guilds', { token: alice.token, raw: '{not json' })).body.error, 'invalid_json');

  console.log('rest contract passed');
} finally {
  server.close(); store.close();
}
