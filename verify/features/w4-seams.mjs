// Acceptance check for FEATURES.md 3.16.0 (core seams).
// Drives the seams through an inline test feature module passed in `features` (FEATURES.md 1.4).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world } from './_kit.mjs';

const dir = tmpDir('w4-seams');
let app; let w;
const hidden = new Map(); // channel id -> Set of user ids the visibility hook hides it from
let throwFor = null; // channel id for which the visibility hook throws
const lockedUsers = new Set();
const seen = { validate: [], after: [], login: [], visible: [] };
const seam = {
  name: 'seamtest',
  setup(api) {
    const { hooks, helpers, HttpError, store } = api;
    hooks.channelTypes.board = { text: false };
    hooks.channelTypes.note = { text: true };
    hooks.channelVisible.push((userId, channel) => {
      seen.visible.push(channel.id);
      if (throwFor === channel.id) throw new Error('visibility hook exploded');
      if (hidden.get(channel.id)?.has(userId)) return false;
      return undefined;
    });
    hooks.validateMessage.push(({ user, channel, body, draft }) => {
      seen.validate.push({ user: user.id, channel: channel.id, content: body.content });
      if (body.content === 'reject-me') throw new HttpError(400, 'rejected_by_hook', 'nope');
      if (body.allowme === true) draft.allowEmpty = true;
    });
    hooks.afterMessageCreate.push(({ message, user, channel }) => seen.after.push({ id: message.id, user: user.id, channel: channel.id }));
    hooks.decorateMessages.push((messages) => { for (const m of messages) m.seam = true; });
    hooks.loginChecks.push(async ({ user, body }) => {
      seen.login.push({ user, hasBody: body !== null && typeof body === 'object' });
      if (lockedUsers.has(user.username) && body.code !== 'letmein') throw new HttpError(401, 'code_required', 'Code required.');
    });
    hooks.routes.push({
      method: 'POST', pattern: '/api/test/post', opts: {},
      handler: ({ user, body }) => {
        const { channel, guild } = helpers.channelFor(user, body.channel_id);
        const args = { channel, guild, user, body: body.inner ?? {} };
        if (body.content !== undefined) args.content = body.content;
        if (body.validate !== undefined) args.validate = body.validate;
        if (body.allow_empty !== undefined) args.allowEmpty = body.allow_empty;
        return [201, helpers.postMessage(args)];
      },
    });
    hooks.routes.push({
      method: 'GET', pattern: '/api/test/audience/:id', opts: {},
      handler: ({ params }) => [200, helpers.audienceFor(store.getChannel(params.id))],
    });
    hooks.routes.push({
      method: 'GET', pattern: '/api/test/canview/:id', opts: {},
      handler: ({ user, params }) => [200, { view: helpers.canView(user.id, store.getChannel(params.id)) }],
    });
    hooks.routes.push({
      method: 'POST', pattern: '/api/test/dispatch', opts: {},
      handler: ({ body }) => { helpers.dispatch(body.t, body.d, body.target); return [204]; },
    });
  },
};

const quiet = async (fn) => { const orig = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = orig; } };

try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'search', seam] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave');
  const g = await w.guild(alice, 'Seams', bob, carol);
  const ch = g.general.id;
  const A = await w.stream(alice); const B = await w.stream(bob); const C = await w.stream(carol);
  const mk = (u, name, type) => call('POST', `/api/guilds/${g.id}/channels`, { token: u.token, body: { name, type } });

  // ---- channel types ----
  let r = await mk(alice, 'board-one', 'board');
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.type, 'board'); assert.equal(r.body.guild_id, g.id); assert.equal(r.body.parent_id, null);
  const board = r.body;
  r = await mk(alice, 'note-one', 'note');
  assert.equal(r.status, 201); assert.equal(r.body.type, 'note');
  const note = r.body;
  assert.ok(Number.isInteger(note.position) && note.position > board.position, 'registered types are positioned like text and voice');
  r = await mk(alice, 'x', 'Board'); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_type', 'type names are exact (lowercase)');
  assert.equal((await mk(alice, 'x', 'nothing')).body.error, 'invalid_type', 'unregistered types are refused');
  assert.equal((await mk(alice, 'x', 'dm')).body.error, 'invalid_type', 'dm is not creatable here');
  assert.equal((await mk(alice, 'x', 'thread')).body.error, 'invalid_type', 'nor is thread');
  assert.equal((await mk(bob, 'nope', 'board')).status, 403, 'still needs manage_channels');
  assert.equal((await mk(alice, 'v', 'voice')).status, 201, 'voice still works');
  assert.equal((await call('POST', `/api/guilds/${g.id}/channels`, { token: alice.token, body: { name: 'plain' } })).body.type, 'text', 'default type text');
  r = await call('GET', `/api/guilds/${g.id}/channels`, { token: bob.token });
  assert.ok(r.body.some((c) => c.id === board.id) && r.body.some((c) => c.id === note.id), 'registered types are listed');
  const rd = (await w.stream(alice)).ready.d.guilds.find((x) => x.id === g.id);
  assert.ok(rd.channels.some((c) => c.id === board.id) && rd.channels.some((c) => c.id === note.id), 'and appear in READY');
  assert.equal((await call('GET', `/api/channels/${board.id}/messages`, { token: alice.token })).body.error, 'not_text_channel', 'text:false answers not_text_channel on list');
  r = await call('POST', `/api/channels/${board.id}/messages`, { token: alice.token, body: { content: 'hi' } });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'not_text_channel', 'and on send');
  assert.equal((await call('POST', `/api/channels/${board.id}/typing`, { token: alice.token })).status, 400, 'and on typing');
  assert.equal((await w.send(alice, note.id, 'in a text:true type')).status, 201, 'text:true behaves as a text channel');
  assert.equal((await call('GET', `/api/channels/${note.id}/messages`, { token: bob.token })).status, 200);

  // ---- visibility: channelFor, lists, READY, GUILD_CREATE ----
  const secretMsg = await w.msg(alice, note.id, 'needle in the haystack');
  hidden.set(note.id, new Set([bob.id]));
  assert.equal((await call('GET', `/api/channels/${note.id}/messages`, { token: bob.token })).status, 404, 'channelFor answers 404 for a hidden channel');
  assert.equal((await w.send(bob, note.id, 'sneaky')).status, 404, 'sending too');
  assert.equal((await call('GET', `/api/channels/${note.id}/messages`, { token: alice.token })).status, 200, 'others still see it');
  r = await call('GET', `/api/guilds/${g.id}/channels`, { token: bob.token });
  assert.ok(!r.body.some((c) => c.id === note.id) && r.body.some((c) => c.id === ch), 'GET channels omits the hidden channel only for that user');
  assert.ok((await call('GET', `/api/guilds/${g.id}/channels`, { token: carol.token })).body.some((c) => c.id === note.id));
  const B2 = await w.stream(bob);
  assert.ok(!B2.ready.d.guilds.find((x) => x.id === g.id).channels.some((c) => c.id === note.id), 'READY omits it');
  assert.ok(B2.ready.d.guilds.find((x) => x.id === g.id).channels.some((c) => c.id === ch), 'but keeps visible channels');
  r = await call('GET', `/api/guilds/${g.id}/messages/search?q=needle`, { token: bob.token });
  assert.equal(r.status, 200); assert.equal(r.body.messages.length, 0, 'guild search skips hidden channels');
  assert.equal((await call('GET', `/api/guilds/${g.id}/messages/search?q=needle`, { token: alice.token })).body.messages.length, 1, 'while others find the message');
  assert.ok(secretMsg.id);

  // GUILD_CREATE for a user joining a guild with a channel hidden from them
  const g2 = await w.guild(alice, 'Joinable');
  const hiddenInG2 = await w.channel(alice, g2.id, 'closet', 'note');
  hidden.set(hiddenInG2.id, new Set([dave.id]));
  const D = await w.stream(dave);
  await w.join(g2.id, alice, dave);
  const gc = await D.next((f) => f.t === 'GUILD_CREATE' && f.d.guild.id === g2.id);
  assert.ok(gc.d.channels.some((c) => c.id === g2.general.id) && !gc.d.channels.some((c) => c.id === hiddenInG2.id), 'GUILD_CREATE lists only visible channels');

  // ---- channel-filtered guild dispatches ----
  w.bus.clear();
  r = await w.send(alice, note.id, 'hello hidden room');
  assert.equal(r.status, 201);
  await A.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === r.body.id);
  await C.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === r.body.id);
  await B2.none((f) => f.t === 'MESSAGE_CREATE' && f.d.id === r.body.id, 300);
  const open = await w.msg(alice, ch, 'visible to bob');
  await B2.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === open.id);
  // CHANNEL_UPDATE targeted at the guild with d.id = hidden channel
  assert.equal((await call('POST', '/api/test/dispatch', { token: alice.token, body: { t: 'CHANNEL_UPDATE', d: { ...note, name: 'renamed' }, target: { guild_id: g.id } } })).status, 204);
  await C.next((f) => f.t === 'CHANNEL_UPDATE' && f.d.id === note.id);
  await B2.none((f) => f.t === 'CHANNEL_UPDATE' && f.d.id === note.id, 300);
  assert.equal((await call('POST', '/api/test/dispatch', { token: alice.token, body: { t: 'CHANNEL_UPDATE', d: { id: ch }, target: { guild_id: g.id } } })).status, 204);
  await B2.next((f) => f.t === 'CHANNEL_UPDATE' && f.d.id === ch);
  // target channel_id and d.channel_id both filter
  await call('POST', '/api/test/dispatch', { token: alice.token, body: { t: 'WHATEVER_ONE', d: { x: 1 }, target: { guild_id: g.id, channel_id: note.id } } });
  await call('POST', '/api/test/dispatch', { token: alice.token, body: { t: 'WHATEVER_TWO', d: { channel_id: note.id }, target: { guild_id: g.id } } });
  await call('POST', '/api/test/dispatch', { token: alice.token, body: { t: 'WHATEVER_THREE', d: { z: 1 }, target: { guild_id: g.id } } });
  await C.next((f) => f.t === 'WHATEVER_ONE'); await C.next((f) => f.t === 'WHATEVER_TWO');
  await B2.none((f) => f.t === 'WHATEVER_ONE' || f.t === 'WHATEVER_TWO', 300);
  await B2.next((f) => f.t === 'WHATEVER_THREE');
  await call('POST', '/api/test/dispatch', { token: alice.token, body: { t: 'THREAD_UPDATE', d: { id: note.id }, target: { guild_id: g.id } } });
  await B2.none((f) => f.t === 'THREAD_UPDATE', 300);

  // ---- audienceFor / canView ----
  r = await call('GET', `/api/test/audience/${note.id}`, { token: alice.token });
  assert.deepEqual(r.body, { guild_id: g.id, channel_id: note.id }, 'audienceFor(guild channel) = { guild_id, channel_id }');
  assert.equal((await call('GET', `/api/test/canview/${note.id}`, { token: bob.token })).body.view, false, 'canView applies the hook');
  assert.equal((await call('GET', `/api/test/canview/${note.id}`, { token: alice.token })).body.view, true);
  const dm = app.store.createChannel({ guildId: null, name: 'dm-x', type: 'dm' });
  assert.equal((await call('GET', `/api/test/canview/${dm.id}`, { token: bob.token })).body.view, true, 'DM channels are always viewable here');

  // ---- a throwing hook hides ----
  throwFor = ch;
  await quiet(async () => {
    assert.equal((await call('GET', `/api/channels/${ch}/messages`, { token: alice.token })).status, 404, 'a throwing visibility hook hides the channel from everyone');
    assert.ok(!(await call('GET', `/api/guilds/${g.id}/channels`, { token: alice.token })).body.some((c) => c.id === ch), 'and from lists');
  });
  throwFor = null;
  assert.equal((await call('GET', `/api/channels/${ch}/messages`, { token: alice.token })).status, 200, 'hooks are consulted again on the next request');
  hidden.delete(note.id);
  assert.equal((await call('GET', `/api/channels/${note.id}/messages`, { token: bob.token })).status, 200, 'visibility is evaluated live');

  // ---- helpers.postMessage ----
  const post = (u, body) => call('POST', '/api/test/post', { token: u.token, body });
  seen.validate.length = 0; seen.after.length = 0; w.bus.clear();
  r = await post(bob, { channel_id: ch, inner: { content: 'via helper' } });
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.content, 'via helper'); assert.equal(r.body.author.id, bob.id, 'author is the passed user');
  assert.equal(r.body.seam, true, 'result is decorated');
  assert.ok(seen.validate.some((v) => v.content === 'via helper' && v.user === bob.id && v.channel === ch), 'validateMessage ran with the body');
  assert.ok(seen.after.some((a) => a.id === r.body.id && a.user === bob.id), 'afterMessageCreate ran');
  const ev = w.seen((p) => p.t === 'MESSAGE_CREATE' && p.d.id === r.body.id)[0];
  assert.ok(ev && ev.guild_id === g.id && ev.channel_id === ch, 'MESSAGE_CREATE dispatched with audienceFor(channel)');
  await A.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === r.body.id);
  assert.equal((await call('GET', `/api/channels/${ch}/messages?limit=1`, { token: alice.token })).body[0].id, r.body.id, 'the message is stored');
  r = await post(bob, { channel_id: ch, content: 'explicit content', inner: { content: 'body content' } });
  assert.equal(r.body.content, 'explicit content', 'content overrides body.content');
  r = await post(bob, { channel_id: ch, inner: { content: '  padded  ' } });
  assert.equal(r.body.content, 'padded', 'content is trimmed');
  r = await post(bob, { channel_id: ch, inner: { content: 'reject-me' } });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'rejected_by_hook', 'a validateMessage error propagates');
  const before = seen.after.length;
  r = await post(bob, { channel_id: ch, inner: { content: 'reject-me' }, validate: false });
  assert.equal(r.status, 201, 'validate:false skips validateMessage'); assert.equal(seen.after.length, before + 1, 'afterMessageCreate still runs');
  r = await post(bob, { channel_id: ch, inner: { content: 'x' }, content: '' });
  assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_content', 'empty content fails the content check');
  r = await post(bob, { channel_id: ch, inner: {}, validate: false });
  assert.equal(r.body.error, 'invalid_content', 'validate:false does not skip the content check');
  r = await post(bob, { channel_id: ch, content: 'y'.repeat(2001), validate: false });
  assert.equal(r.body.error, 'invalid_content', 'over 2000 is refused');
  r = await post(bob, { channel_id: ch, inner: {}, content: '', allow_empty: true });
  assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.content, '', 'allowEmpty permits an empty message');
  r = await post(bob, { channel_id: ch, inner: { content: '', allowme: true }, content: '' });
  assert.equal(r.status, 201, 'a validateMessage hook may set draft.allowEmpty');
  r = await w.send(bob, ch, '', { allowme: true });
  assert.equal(r.status, 201, 'the core POST honours draft.allowEmpty'); assert.equal(r.body.content, '');
  assert.equal((await w.send(bob, ch, '   ')).body.error, 'invalid_content', 'otherwise empty content stays refused');
  assert.equal((await w.send(bob, ch, 'z'.repeat(2001))).status, 400);
  assert.equal((await w.send(bob, ch, 'z'.repeat(2000))).status, 201);
  assert.equal((await call('POST', '/api/test/post', { token: bob.token, body: { channel_id: hiddenInG2.id, inner: { content: 'x' } } })).status, 404, 'channelFor still guards non-members');

  // ---- loginChecks ----
  const sessions = (name) => app.store.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = (SELECT id FROM users WHERE username = ?)').get(name).n;
  assert.equal((await call('POST', '/api/auth/login', { body: { username: 'dave', password: 'password-dave' } })).status, 200, 'passes when not locked');
  lockedUsers.add('dave');
  const n0 = sessions('dave'); seen.login.length = 0;
  r = await call('POST', '/api/auth/login', { body: { username: 'dave', password: 'password-dave' } });
  assert.equal(r.status, 401); assert.equal(r.body.error, 'code_required', 'a throwing loginCheck rejects the login with its error');
  assert.equal(r.body.token, undefined, 'no token is issued');
  assert.equal(sessions('dave'), n0, 'and no session row is created');
  assert.deepEqual(seen.login[0].user, { id: dave.id, username: 'dave' }, 'hook receives { id, username }'); assert.ok(seen.login[0].hasBody, 'and the body');
  r = await call('POST', '/api/auth/login', { body: { username: 'dave', password: 'password-dave', code: 'letmein' } });
  assert.equal(r.status, 200); assert.ok(r.body.token); assert.equal(sessions('dave'), n0 + 1, 'satisfied checks create the session');
  seen.login.length = 0;
  r = await call('POST', '/api/auth/login', { body: { username: 'dave', password: 'wrong-password' } });
  assert.equal(r.status, 401); assert.equal(r.body.error, 'invalid_credentials'); assert.equal(seen.login.length, 0, 'checks run only after the password matched');
  lockedUsers.clear();

  console.log('w4-seams check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
