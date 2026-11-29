// Acceptance check for FEATURES.md 3.16.9 (bots: applications, commands, interactions).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sameIds } from './_kit.mjs';

const dir = tmpDir('w4-bots');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'bots'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Workshop', bob, carol);
  const gen = g.general;
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const A = await w.stream(alice); const B = await w.stream(bob); const E = await w.stream(eve);
  assert.deepEqual(A.ready.d.guilds.find((x) => x.id === g.id).bot_ids, [], 'READY carries an empty bot_ids list');

  const mkApp = (u, body) => call('POST', '/api/applications', { token: u && u.token, body });
  const login = async (username, password) => {
    const res = await fetch(w.base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
    return { status: res.status, body: await res.json() };
  };
  const addBot = (u, gid, application_id) => call('POST', `/api/guilds/${gid}/bots`, { token: u.token, body: { application_id } });
  const putCmds = (token, body) => call('PUT', '/api/applications/@me/commands', { token, body });
  const cmds = async (u, gid = g.id) => (await call('GET', `/api/guilds/${gid}/commands`, { token: u.token })).body;
  const invoke = (u, cid, command_id, options) => call('POST', `/api/channels/${cid}/interactions`, { token: u && u.token, body: options === undefined ? { command_id } : { command_id, options } });

  // ---- create applications: validation ----
  assert.equal((await mkApp(null, { name: 'x', username: 'xbot' })).status, 401, 'needs auth');
  for (const bad of [{ username: 'nameless' }, { name: '', username: 'emptyname' }, { name: 'n'.repeat(33), username: 'longname' }]) {
    const r = await mkApp(alice, bad); assert.equal(r.status, 400, 'invalid name ' + JSON.stringify(bad)); assert.equal(typeof r.body.error, 'string');
  }
  let r = await mkApp(alice, { name: 'Bad', username: 'bad name!' }); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_username');
  r = await mkApp(alice, { name: 'Bad', username: 'a' }); assert.equal(r.body.error, 'invalid_username', 'too short');
  r = await mkApp(alice, { name: 'Bad' }); assert.equal(r.body.error, 'invalid_username', 'username is required');
  r = await mkApp(alice, { name: 'Taken', username: 'ALICE' }); assert.equal(r.status, 409); assert.equal(r.body.error, 'username_taken', 'case-insensitive, like registration');
  assert.equal(count('SELECT COUNT(*) AS n FROM applications'), 0, 'rejected creates leave no rows');

  // ---- create applications: shape and bot sessions ----
  const guildBotsFor = async (u) => (await call('GET', '/api/guilds', { token: u.token })).body;
  r = await mkApp(alice, { name: 'Echo', username: 'echobot' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body).sort(), ['bot', 'id', 'name', 'token']);
  const echo = r.body; assert.equal(echo.name, 'Echo'); assert.equal(echo.bot.username, 'echobot'); assert.ok(echo.bot.id && echo.bot.id !== alice.id);
  assert.equal(typeof echo.token, 'string'); assert.ok(echo.token.length >= 20);
  const eb = { token: echo.token, id: echo.bot.id, name: 'echobot' };
  const me = await call('GET', '/api/users/@me', { token: eb.token });
  assert.equal(me.status, 200, 'the bot token works on REST'); assert.equal(me.body.id, eb.id); assert.equal(me.body.username, 'echobot');
  assert.deepEqual(await guildBotsFor(eb), [], 'the bot is in no guild yet');
  r = await login('echobot', 'password-echobot'); assert.equal(r.status, 401); assert.equal(r.body.error, 'invalid_credentials', 'a bot cannot log in with a password');
  r = await login('echobot', eb.token); assert.equal(r.status, 401, 'nor with its own token as the password');
  r = await login('echobot', ''); assert.equal(r.status, 401);
  assert.equal(count('SELECT COUNT(*) AS n FROM applications WHERE owner_id = ?', alice.id), 1);

  // ---- list ----
  r = await call('GET', '/api/applications', { token: alice.token });
  assert.equal(r.status, 200); assert.equal(r.body.length, 1); assert.equal(r.body[0].id, echo.id); assert.equal(r.body[0].name, 'Echo'); assert.equal(r.body[0].bot.id, eb.id);
  assert.ok(!JSON.stringify(r.body).includes(eb.token), 'the list never carries the token'); assert.ok(!('token' in r.body[0]));
  assert.deepEqual((await call('GET', '/api/applications', { token: bob.token })).body, [], 'apps are per owner');
  assert.equal((await call('GET', '/api/applications')).status, 401);

  // ---- add to a guild ----
  const BOT = await w.stream(eb);
  assert.deepEqual(BOT.ready.d.guilds, [], 'the bot has an empty READY before it is added');
  const carolApp = (await mkApp(carol, { name: 'Carol Tool', username: 'carolbot' })).body;
  assert.equal(carolApp.name, 'Carol Tool');
  assert.equal((await addBot(bob, g.id, echo.id)).status, 403, 'plain members cannot add bots');
  assert.equal((await addBot(alice, g.id, carolApp.id)).status, 403, 'only the owner of the app can add it');
  assert.equal((await addBot(eve, g.id, echo.id)).status, 404, 'outsiders get 404');
  assert.ok([400, 404].includes((await addBot(alice, g.id, 'nonexistent')).status), 'unknown application');
  assert.equal((await call('POST', `/api/guilds/${g.id}/bots`, { body: { application_id: echo.id } })).status, 401);
  assert.deepEqual((await cmds(alice)), [], 'no commands before anything is registered');
  w.bus.clear();
  assert.equal((await addBot(alice, g.id, echo.id)).status, 204);
  const madd = w.seen((p) => p.t === 'GUILD_MEMBER_ADD' && p.d.member.user.id === eb.id)[0];
  assert.ok(madd && madd.guild_id === g.id && madd.d.guild_id === g.id, 'GUILD_MEMBER_ADD to the guild');
  const gcr = w.seen((p) => p.t === 'GUILD_CREATE' && p.user_ids && p.user_ids.includes(eb.id))[0];
  assert.ok(gcr && sameIds(gcr.user_ids, [eb.id]) && gcr.d.guild.id === g.id, 'GUILD_CREATE to the bot'); assert.ok(gcr.d.bot_ids.includes(eb.id), 'GUILD_CREATE carries bot_ids');
  await A.next((f) => f.t === 'GUILD_MEMBER_ADD' && f.d.member.user.id === eb.id);
  await E.none((f) => f.t === 'GUILD_MEMBER_ADD', 300);
  await BOT.next((f) => f.t === 'GUILD_CREATE' && f.d.guild.id === g.id);
  assert.ok((await call('GET', `/api/guilds/${g.id}/members`, { token: alice.token })).body.some((m) => m.user.id === eb.id), 'the bot is a member');
  assert.equal((await guildBotsFor(eb)).length, 1, 'and sees the guild with its token');
  assert.deepEqual((await w.stream(alice)).ready.d.guilds.find((x) => x.id === g.id).bot_ids, [eb.id], 'READY bot_ids lists the bot');

  // bob may add his own bot once he holds manage_guild
  const mg = (await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name: 'Stewards', permissions: ['manage_guild'] } })).body;
  const bobApp = (await mkApp(bob, { name: 'Bob Bot', username: 'bobbot' })).body;
  assert.equal((await addBot(bob, g.id, bobApp.id)).status, 403, 'owning the app is not enough without manage_guild');
  assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${bob.id}/roles/${mg.id}`, { token: alice.token })).status, 204);
  assert.equal((await addBot(bob, g.id, bobApp.id)).status, 204, 'manage_guild plus ownership works');
  const bb = { token: bobApp.token, id: bobApp.bot.id };

  // ---- commands: PUT validation ----
  const opt = { name: 'text', description: 'What to echo', required: true };
  assert.equal((await putCmds(alice.token, [])).status, 403, 'only a bot may register commands');
  assert.equal((await call('PUT', '/api/applications/@me/commands', { body: [] })).status, 401);
  const badSets = {
    'not an array': { name: 'x' },
    'uppercase name': [{ name: 'Echo', description: 'd', options: [] }],
    'name with space': [{ name: 'a b', description: 'd', options: [] }],
    'empty name': [{ name: '', description: 'd', options: [] }],
    'long name': [{ name: 'a'.repeat(33), description: 'd', options: [] }],
    'empty description': [{ name: 'ok', description: '', options: [] }],
    'long description': [{ name: 'ok', description: 'd'.repeat(101), options: [] }],
    'duplicate names': [{ name: 'ok', description: 'd', options: [] }, { name: 'ok', description: 'e', options: [] }],
    'too many options': [{ name: 'ok', description: 'd', options: Array.from({ length: 11 }, (_, i) => ({ name: 'o' + i, description: 'd', required: false })) }],
    'bad option name': [{ name: 'ok', description: 'd', options: [{ name: 'Bad Name', description: 'd', required: false }] }],
    'bad option description': [{ name: 'ok', description: 'd', options: [{ name: 'fine', description: '', required: false }] }],
    'duplicate options': [{ name: 'ok', description: 'd', options: [opt, opt] }],
    'too many commands': Array.from({ length: 51 }, (_, i) => ({ name: 'c' + i, description: 'd', options: [] })),
  };
  for (const [label, body] of Object.entries(badSets)) {
    r = await putCmds(eb.token, body); assert.equal(r.status, 400, label); assert.equal(r.body.error, 'invalid_commands', label);
  }
  assert.equal(count('SELECT COUNT(*) AS n FROM app_commands'), 0, 'nothing was stored by the rejected calls');
  r = await putCmds(eb.token, Array.from({ length: 50 }, (_, i) => ({ name: 'c' + i, description: 'd', options: [] })));
  assert.equal(r.status, 200, '50 commands are fine'); assert.equal(r.body.length, 50);
  r = await putCmds(eb.token, []); assert.equal(r.status, 200); assert.deepEqual(r.body, [], 'an empty list clears them');

  // ---- commands: PUT success, replace-all, GET ----
  r = await putCmds(eb.token, [
    { name: 'echo', description: 'Repeat text back', options: [opt, { name: 'loud', description: 'Shout it', required: false }] },
    { name: 'ping_me-2', description: 'Say pong' },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.length, 2);
  const echoCmd = r.body.find((c) => c.name === 'echo'); const pingCmd = r.body.find((c) => c.name === 'ping_me-2');
  assert.ok(echoCmd && pingCmd && echoCmd.id && echoCmd.id !== pingCmd.id);
  assert.equal(echoCmd.application_id, echo.id); assert.equal(echoCmd.description, 'Repeat text back');
  assert.deepEqual(echoCmd.options.map((o) => [o.name, !!o.required]), [['text', true], ['loud', false]]);
  assert.deepEqual(pingCmd.options, [], 'options default to an empty list');
  await putCmds(bb.token, [{ name: 'roll', description: 'Roll a die', options: [] }]);
  const carolCmds = await putCmds(carolApp.token, [{ name: 'secret', description: 'Not in this guild', options: [] }]);
  assert.equal(carolCmds.status, 200);
  r = await call('GET', `/api/guilds/${g.id}/commands`, { token: carol.token });
  assert.equal(r.status, 200); const names = r.body.map((c) => c.name).sort();
  assert.deepEqual(names, ['echo', 'ping_me-2', 'roll'], 'only commands of bots in this guild');
  const listedEcho = r.body.find((c) => c.name === 'echo');
  assert.deepEqual(Object.keys(listedEcho).sort(), ['application_id', 'bot', 'description', 'id', 'name', 'options']);
  assert.equal(listedEcho.id, echoCmd.id); assert.equal(listedEcho.bot.id, eb.id); assert.equal(listedEcho.bot.username, 'echobot'); assert.equal(listedEcho.options.length, 2);
  assert.equal((await call('GET', `/api/guilds/${g.id}/commands`, { token: eve.token })).status, 404, 'outsiders cannot list commands');
  assert.equal((await call('GET', `/api/guilds/${g.id}/commands`)).status, 401);
  r = await putCmds(eb.token, [{ name: 'echo', description: 'Repeat text back', options: [opt, { name: 'loud', description: 'Shout it', required: false }] }, { name: 'ping_me-2', description: 'Say pong' }, { name: 'extra', description: 'New one' }]);
  assert.equal(r.status, 200); assert.equal(r.body.length, 3);
  r = await putCmds(eb.token, [{ name: 'echo', description: 'Repeat text back', options: [opt, { name: 'loud', description: 'Shout it', required: false }] }, { name: 'ping_me-2', description: 'Say pong' }]);
  assert.equal(r.body.length, 2, 'PUT replaces every earlier command'); assert.equal(count('SELECT COUNT(*) AS n FROM app_commands WHERE application_id = ?', echo.id), 2);
  const c2 = await cmds(bob); const echoNow = c2.find((c) => c.name === 'echo'); const pingNow = c2.find((c) => c.name === 'ping_me-2'); const rollNow = c2.find((c) => c.name === 'roll');
  assert.ok(echoNow && pingNow && rollNow && !c2.some((c) => c.name === 'extra'));

  // ---- interactions: validation ----
  assert.equal((await invoke(null, gen.id, echoNow.id, { text: 'x' })).status, 401);
  assert.equal((await invoke(eve, gen.id, echoNow.id, { text: 'x' })).status, 404, 'outsiders cannot reach the channel');
  assert.equal((await invoke(bob, 'nonexistent', echoNow.id, { text: 'x' })).status, 404, 'unknown channel');
  for (const [label, options] of Object.entries({ 'missing required option': {}, 'unknown option': { text: 'x', bogus: 'y' }, 'empty value': { text: '' }, 'long value': { text: 'v'.repeat(1001) }, 'non-string value': { text: 5 }, 'options as array': ['text'] })) {
    r = await invoke(bob, gen.id, echoNow.id, options); assert.equal(r.status, 400, label); assert.equal(r.body.error, 'invalid_options', label);
  }
  r = await invoke(bob, gen.id, echoNow.id); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_options', 'options omitted but one is required');
  assert.ok([400, 404].includes((await invoke(bob, gen.id, 'nonexistent', {})).status), 'unknown command');
  assert.ok([400, 404].includes((await invoke(bob, gen.id, carolCmds.body[0].id, {})).status), 'a command whose bot is not in the guild');
  assert.equal(count('SELECT COUNT(*) AS n FROM message_interactions'), 0);

  // ---- interactions: delivery to the bot only ----
  w.bus.clear();
  assert.equal((await invoke(bob, gen.id, echoNow.id, { text: 'hello there', loud: 'yes' })).status, 204);
  const ic = w.seen((p) => p.t === 'INTERACTION_CREATE')[0];
  assert.ok(ic && sameIds(ic.user_ids, [eb.id]), 'INTERACTION_CREATE goes to the bot only');
  assert.ok(ic.d.id && typeof ic.d.id === 'string'); assert.equal(ic.d.application_id, echo.id);
  assert.deepEqual(ic.d.command, { id: echoNow.id, name: 'echo' }); assert.deepEqual(ic.d.options, { text: 'hello there', loud: 'yes' });
  assert.equal(ic.d.channel_id, gen.id); assert.equal(ic.d.guild_id, g.id); assert.equal(ic.d.user.id, bob.id); assert.equal(ic.d.user.username, 'bob');
  const iid = ic.d.id;
  const got = await BOT.next((f) => f.t === 'INTERACTION_CREATE' && f.d.id === iid); assert.equal(got.d.options.text, 'hello there');
  await A.none((f) => f.t === 'INTERACTION_CREATE', 300); await B.none((f) => f.t === 'INTERACTION_CREATE', 100);
  assert.equal((await invoke(carol, gen.id, pingNow.id)).status, 204, 'a command without options needs no options key');
  const ping = w.seen((p) => p.t === 'INTERACTION_CREATE' && p.d.command.name === 'ping_me-2')[0];
  assert.ok(ping && ping.d.options && Object.keys(ping.d.options).length === 0, 'options default to an empty object');
  assert.notEqual(ping.d.id, iid, 'ids are unique');
  w.bus.clear();
  assert.equal((await invoke(carol, gen.id, rollNow.id)).status, 204);
  assert.ok(sameIds(w.seen((p) => p.t === 'INTERACTION_CREATE')[0].user_ids, [bb.id]), 'other bots get their own interactions');

  // ---- replies ----
  const reply = (token, cid, content, interaction_id) => call('POST', `/api/channels/${cid}/messages`, { token, body: interaction_id === undefined ? { content } : { content, interaction_id } });
  r = await reply(bob.token, gen.id, 'sneaky', iid); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_interaction', 'only that bot may reply to it');
  r = await reply(bb.token, gen.id, 'wrong bot', iid); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_interaction', 'another bot cannot either');
  r = await reply(eb.token, gen.id, 'unknown', 'no-such-interaction'); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_interaction');
  const gen2 = await w.channel(alice, g.id, 'elsewhere');
  r = await reply(eb.token, gen2.id, 'wrong channel', iid); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_interaction', 'in that channel only');
  assert.equal(count('SELECT COUNT(*) AS n FROM message_interactions'), 0, 'failed replies consume nothing');
  w.bus.clear();
  r = await reply(eb.token, gen.id, 'hello there', iid);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(r.body.interaction, { id: iid, user: { id: bob.id, username: 'bob' }, command_name: 'echo' }, 'interaction decoration');
  assert.equal(r.body.author.id, eb.id); assert.equal(r.body.author.bot, true, 'bot authors are marked');
  const mc = w.seen((p) => p.t === 'MESSAGE_CREATE' && p.d.id === r.body.id)[0];
  assert.ok(mc && mc.d.interaction.command_name === 'echo' && mc.d.author.bot === true, 'the dispatched message is decorated');
  const live = await B.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === r.body.id); assert.equal(live.d.interaction.user.id, bob.id);
  assert.equal(count('SELECT COUNT(*) AS n FROM message_interactions WHERE interaction_id = ?', iid), 1);
  r = await reply(eb.token, gen.id, 'second try', iid); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_interaction', 'an interaction is answered once');
  r = await reply(eb.token, gen.id, 'a plain bot message');
  assert.equal(r.status, 201, 'bots use the normal message route'); assert.equal(r.body.interaction, null, 'interaction is null on ordinary messages'); assert.equal(r.body.author.bot, true);
  const human = await w.msg(bob, gen.id, 'just a person');
  assert.equal(human.interaction, null); assert.ok(!human.author.bot, 'humans are not bots');
  const hist = (await call('GET', `/api/channels/${gen.id}/messages?limit=50`, { token: alice.token })).body;
  assert.ok(hist.some((m) => m.interaction && m.interaction.id === iid && m.author.bot === true), 'history is decorated');
  assert.equal(hist.find((m) => m.id === human.id).interaction, null);

  // ---- reset token ----
  assert.equal((await call('POST', `/api/applications/${echo.id}/reset-token`, { token: bob.token })).status, 403, 'only the owner resets');
  assert.equal((await call('POST', `/api/applications/${echo.id}/reset-token`, { token: eve.token })).status, 403);
  assert.equal((await call('POST', '/api/applications/nonexistent/reset-token', { token: alice.token })).status, 404);
  r = await call('POST', `/api/applications/${echo.id}/reset-token`, { token: alice.token });
  assert.equal(r.status, 200); assert.equal(typeof r.body.token, 'string'); assert.notEqual(r.body.token, eb.token);
  assert.equal((await call('GET', '/api/users/@me', { token: eb.token })).status, 401, 'every older bot session is revoked');
  assert.equal((await call('GET', '/api/users/@me', { token: r.body.token })).body.id, eb.id, 'the new token works');
  eb.token = r.body.token;
  assert.equal((await reply(eb.token, gen.id, 'back online')).status, 201);

  // ---- delete ----
  assert.equal((await call('DELETE', `/api/applications/${echo.id}`, { token: bob.token })).status, 403, 'only the owner deletes');
  assert.equal((await call('DELETE', '/api/applications/nonexistent', { token: alice.token })).status, 404);
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/applications/${echo.id}`, { token: alice.token })).status, 204);
  const rem = w.seen((p) => p.t === 'GUILD_MEMBER_REMOVE' && p.d.user.id === eb.id)[0];
  assert.ok(rem && rem.guild_id === g.id, 'the bot leaves the guild with the usual dispatch');
  assert.equal((await call('GET', '/api/users/@me', { token: eb.token })).status, 401, 'its sessions end');
  assert.equal((await call('GET', '/api/applications', { token: alice.token })).body.length, 0, 'the app is gone');
  assert.equal(count('SELECT COUNT(*) AS n FROM app_commands WHERE application_id = ?', echo.id), 0, 'with its commands');
  assert.ok(!(await cmds(alice)).some((c) => c.name === 'echo'), 'and its commands are no longer offered');
  assert.equal((await call('GET', `/api/guilds/${g.id}/members`, { token: alice.token })).body.some((m) => m.user.id === eb.id), false);
  assert.equal(app.store.getUser(eb.id).username, 'echobot', 'the user row stays so messages keep their author');
  const old = (await call('GET', `/api/channels/${gen.id}/messages?limit=50`, { token: alice.token })).body.find((m) => m.interaction && m.interaction.id === iid);
  assert.ok(old && old.author.username === 'echobot', 'old bot messages keep their author');
  assert.equal((await call('DELETE', `/api/applications/${echo.id}`, { token: alice.token })).status, 404, 'twice');
  assert.deepEqual((await w.stream(alice)).ready.d.guilds.find((x) => x.id === g.id).bot_ids, [bb.id], 'bot_ids follows the membership');
  assert.equal(count('SELECT COUNT(*) AS n FROM applications'), 2);

  // ---- cleanup with the guild ----
  assert.equal(app.store.deleteGuild(g.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM message_interactions'), 0, 'deleting the guild removes interaction records');

  console.log('w4-bots check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
