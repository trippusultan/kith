// Acceptance check for FEATURES.md 3.16.11 (automod).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sameIds } from './_kit.mjs';

const dir = tmpDir('w4-automod');
let app; let w;
const DEFAULT_TEXT = "Your message was blocked by this guild's rules.";
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'bans', 'mentions', 'threads', 'automod'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave');
  const erin = await w.reg('erin'); const frank = await w.reg('frank'); const timmy = await w.reg('timmy'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Rules', bob, carol, dave, erin, frank, timmy);
  const g2 = await w.guild(alice, 'Limits');
  const gen = g.general;
  const exch = await w.channel(alice, g.id, 'exempt-zone');
  const alerts = await w.channel(alice, g.id, 'alerts');
  const voice = await w.channel(alice, g.id, 'talk', 'voice');
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const role = async (name, permissions = []) => (await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name, permissions } })).body;
  const give = async (u, r) => assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${u.id}/roles/${r.id}`, { token: alice.token })).status, 204);
  const stewards = await role('Stewards', ['manage_guild']); await give(bob, stewards);
  const trusted = await role('Trusted'); await give(dave, trusted);
  const alpha = await role('Alpha'); const beta = await role('Beta');
  const A = await w.stream(alice); const Bo = await w.stream(bob); const C = await w.stream(carol); const E = await w.stream(eve);

  const rulesUrl = `/api/guilds/${g.id}/automod/rules`;
  const base = { name: 'rule', enabled: true, trigger: 'keyword', keywords: [], allow_list: [], actions: [{ type: 'block', message: '' }], exempt_roles: [], exempt_channels: [] };
  const mk = (u, over = {}, gid = g.id) => call('POST', `/api/guilds/${gid}/automod/rules`, { token: u && u.token, body: { ...base, ...over } });
  const mkOk = async (over) => { const r = await mk(alice, over); assert.equal(r.status, 201, 'create ' + over.name + ': ' + JSON.stringify(r.body)); return r.body; };
  const drop = async (rule) => assert.equal((await call('DELETE', `${rulesUrl}/${rule.id}`, { token: alice.token })).status, 204, 'delete ' + rule.name);
  const say = (u, cid, content) => w.send(u, cid, content);
  const blocked = async (u, content, cid = gen.id, text = DEFAULT_TEXT) => {
    const r = await say(u, cid, content);
    assert.equal(r.status, 400, 'blocked: ' + content + ' -> ' + JSON.stringify(r.body)); assert.equal(r.body.error, 'automod_blocked'); assert.equal(r.body.message, text);
  };
  const passes = async (u, content, cid = gen.id) => { const r = await say(u, cid, content); assert.equal(r.status, 201, 'allowed: ' + content + ' -> ' + JSON.stringify(r.body)); return r.body; };
  const history = async (cid, u = alice) => (await call('GET', `/api/channels/${cid}/messages?limit=100`, { token: u.token })).body;

  // ---- CRUD: permissions ----
  let r = await mk(carol); assert.equal(r.status, 403, 'plain members cannot create');
  assert.equal((await mk(eve)).status, 404, 'outsiders get 404'); assert.equal((await mk(null)).status, 401, 'needs auth');
  assert.equal((await call('GET', rulesUrl, { token: carol.token })).status, 403, 'nor list'); assert.equal((await call('GET', rulesUrl, { token: eve.token })).status, 404);
  assert.deepEqual((await call('GET', rulesUrl, { token: bob.token })).body, [], 'manage_guild holders list: no rules yet');

  // ---- CRUD: validation ----
  const bad = {
    'empty name': { name: '' }, 'long name': { name: 'n'.repeat(101) }, 'unknown trigger': { trigger: 'regex' },
    'too many keywords': { keywords: Array.from({ length: 51 }, (_, i) => 'k' + i) }, 'empty keyword': { keywords: [''] }, 'long keyword': { keywords: ['k'.repeat(61)] },
    'too many allow words': { allow_list: Array.from({ length: 51 }, (_, i) => 'a' + i) },
    'mention_spam without limit': { trigger: 'mention_spam' }, 'limit 0': { trigger: 'mention_spam', mention_limit: 0 }, 'limit 51': { trigger: 'mention_spam', mention_limit: 51 },
    'no actions': { actions: [] }, 'four actions': { actions: [{ type: 'block' }, { type: 'alert', channel_id: alerts.id }, { type: 'timeout', seconds: 60 }, { type: 'block' }] },
    'unknown action': { actions: [{ type: 'ban' }] }, 'long block message': { actions: [{ type: 'block', message: 'm'.repeat(151) }] },
    'alert without channel': { actions: [{ type: 'alert' }] }, 'alert to a voice channel': { actions: [{ type: 'alert', channel_id: voice.id }] },
    'alert to another guild': { actions: [{ type: 'alert', channel_id: g2.general.id }] }, 'alert to nowhere': { actions: [{ type: 'alert', channel_id: 'nonexistent' }] },
    'timeout too short': { actions: [{ type: 'timeout', seconds: 59 }] }, 'timeout too long': { actions: [{ type: 'timeout', seconds: 604801 }] }, 'timeout not a number': { actions: [{ type: 'timeout', seconds: 'soon' }] },
  };
  for (const [label, over] of Object.entries(bad)) { r = await mk(alice, over); assert.equal(r.status, 400, label); assert.equal(r.body.error, 'invalid_rule', label); }
  assert.equal(count('SELECT COUNT(*) AS n FROM automod_rules WHERE guild_id = ?', g.id), 0, 'rejected rules leave no rows');

  // ---- CRUD: create, events for manage_guild holders only ----
  w.bus.clear();
  r = await mk(alice, { name: 'First', keywords: ['alpha'], actions: [{ type: 'block', message: 'Custom text' }] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  for (const k of ['id', 'guild_id', 'name', 'enabled', 'trigger', 'keywords', 'allow_list', 'mention_limit', 'actions', 'exempt_roles', 'exempt_channels']) assert.ok(k in r.body, 'rule has ' + k);
  const first = r.body;
  assert.equal(first.guild_id, g.id); assert.equal(first.name, 'First'); assert.equal(first.enabled, true); assert.equal(first.trigger, 'keyword');
  assert.deepEqual(first.keywords, ['alpha']); assert.deepEqual(first.allow_list, []); assert.deepEqual(first.actions, [{ type: 'block', message: 'Custom text' }]);
  assert.deepEqual(first.exempt_roles, []); assert.deepEqual(first.exempt_channels, []);
  const up = w.seen((p) => p.t === 'AUTOMOD_RULES_UPDATE')[0];
  assert.ok(up && sameIds(up.user_ids || [], [alice.id, bob.id]), 'AUTOMOD_RULES_UPDATE goes to manage_guild holders (owner and stewards) only');
  assert.equal(up.d.guild_id, g.id); assert.ok(up.d.rules.length === 1 && up.d.rules[0].id === first.id, 'with the full list');
  await A.next((f) => f.t === 'AUTOMOD_RULES_UPDATE' && f.d.rules.length === 1); await Bo.next((f) => f.t === 'AUTOMOD_RULES_UPDATE');
  await C.none((f) => f.t === 'AUTOMOD_RULES_UPDATE', 300); await E.none((f) => f.t === 'AUTOMOD_RULES_UPDATE', 100);
  assert.equal((await mk(bob, { name: 'By bob', trigger: 'links', keywords: ['x'], actions: [{ type: 'alert', channel_id: alerts.id }] })).status, 201, 'a manage_guild role may create');

  // ---- CRUD: get, patch, delete ----
  r = await call('GET', rulesUrl, { token: bob.token }); assert.equal(r.status, 200); assert.equal(r.body.length, 2);
  assert.equal(r.body[0].id, first.id, 'creation order'); const second = r.body[1];
  const pa = (u, rid, body) => call('PATCH', `${rulesUrl}/${rid}`, { token: u.token, body });
  assert.equal((await pa(carol, first.id, { name: 'x' })).status, 403); assert.equal((await pa(eve, first.id, { name: 'x' })).status, 404);
  assert.equal((await pa(alice, 'nonexistent', { name: 'x' })).status, 404, 'unknown rule');
  assert.equal((await pa(alice, first.id, { name: '' })).body.error, 'invalid_rule'); assert.equal((await pa(alice, first.id, { actions: [] })).body.error, 'invalid_rule');
  assert.equal((await pa(alice, first.id, { keywords: ['k'.repeat(61)] })).status, 400);
  w.bus.clear();
  r = await pa(bob, first.id, { name: 'Renamed' });
  assert.equal(r.status, 200); assert.equal(r.body.name, 'Renamed'); assert.deepEqual(r.body.keywords, ['alpha'], 'partial patch keeps the rest'); assert.deepEqual(r.body.actions, first.actions);
  assert.ok(w.seen((p) => p.t === 'AUTOMOD_RULES_UPDATE' && p.d.rules.some((x) => x.name === 'Renamed')).length === 1, 'patch dispatches');
  r = await pa(alice, first.id, { enabled: false, keywords: ['alpha', 'beta'], allow_list: ['gamma'] }); assert.equal(r.body.enabled, false); assert.deepEqual(r.body.keywords, ['alpha', 'beta']);
  w.bus.clear();
  assert.equal((await call('DELETE', `${rulesUrl}/${second.id}`, { token: carol.token })).status, 403);
  assert.equal((await call('DELETE', `${rulesUrl}/${second.id}`, { token: alice.token })).status, 204);
  assert.equal((await call('DELETE', `${rulesUrl}/${second.id}`, { token: alice.token })).status, 404, 'twice');
  assert.ok(w.seen((p) => p.t === 'AUTOMOD_RULES_UPDATE' && p.d.rules.length === 1).length === 1, 'delete dispatches the new list');
  await drop(first);
  assert.deepEqual((await call('GET', rulesUrl, { token: alice.token })).body, []);

  // ---- limit of 10 (other guild) ----
  for (let i = 0; i < 10; i++) assert.equal((await mk(alice, { name: 'r' + i, keywords: ['k'] }, g2.id)).status, 201, 'rule ' + i);
  r = await mk(alice, { name: 'r10', keywords: ['k'] }, g2.id); assert.equal(r.status, 400); assert.equal(r.body.error, 'limit_reached', 'the 11th rule');
  assert.equal((await mk(alice, { name: 'fine here', keywords: ['k'] })).status, 201, 'limits are per guild');
  for (const x of (await call('GET', rulesUrl, { token: alice.token })).body) await drop(x);

  // ---- keywords: whole words, wildcards, case ----
  let rule = await mkOk({ name: 'Words', keywords: ['badword', 'spam*', '*cuss'], actions: [{ type: 'block', message: '' }] });
  await blocked(carol, 'this is a badword here'); await blocked(carol, 'BADWORD'); await blocked(carol, 'Badword!'); await blocked(carol, 'x, badword.');
  await passes(carol, 'badwords are many'); await passes(carol, 'xbadword'); await passes(carol, 'bad word'); await passes(carol, '_badword'); await passes(carol, 'badword_x'); await passes(carol, 'badword1');
  await blocked(carol, 'what a spammer'); await blocked(carol, 'xspamx'); await blocked(carol, 'a long discussion'); await blocked(carol, 'DISCUSS this');
  assert.ok(!(await history(gen.id)).some((m) => ['this is a badword here', 'BADWORD', 'what a spammer'].includes(m.content)), 'blocked messages are not stored');
  assert.ok((await history(gen.id)).some((m) => m.content === 'xbadword'), 'allowed ones are');
  await drop(rule);

  // ---- allow_list is removed before matching ----
  rule = await mkOk({ name: 'Allow', keywords: ['*ass*'], allow_list: ['class', 'assignment'], actions: [{ type: 'block', message: '' }] });
  await passes(carol, 'my class is fun'); await passes(carol, 'the assignment is due'); await passes(carol, 'Class and ASSIGNMENT');
  await blocked(carol, 'you ass'); await blocked(carol, 'a long passage'); await blocked(carol, 'class and ass');
  await drop(rule);

  // ---- custom block text ----
  rule = await mkOk({ name: 'Custom', keywords: ['forbidden'], actions: [{ type: 'block', message: 'Please keep it civil.' }] });
  await blocked(carol, 'forbidden fruit', gen.id, 'Please keep it civil.');
  assert.equal((await say(carol, exch.id, 'forbidden fruit')).body.message, 'Please keep it civil.', 'in every channel');
  await drop(rule);

  // ---- links ----
  rule = await mkOk({ name: 'Links', trigger: 'links', allow_list: ['example.com'], actions: [{ type: 'block', message: 'No links.' }] });
  await blocked(carol, 'see https://evil.org/x', gen.id, 'No links.'); await blocked(carol, 'http://evil.org', gen.id, 'No links.'); await blocked(carol, 'HTTPS://EVIL.ORG/PATH', gen.id, 'No links.');
  await blocked(carol, 'https://notexample.com/a', gen.id, 'No links.'); await blocked(carol, 'https://example.com.evil.org/a', gen.id, 'No links.');
  await blocked(carol, 'ok https://example.com/fine and https://evil.org/bad', gen.id, 'No links.');
  await passes(carol, 'go to http://example.com/a'); await passes(carol, 'https://sub.example.com/x and https://a.b.example.com'); await passes(carol, 'https://EXAMPLE.com:8080/x?y=1');
  await passes(carol, 'visit example.com or evil.org, no scheme'); await passes(carol, 'plain words only');
  await drop(rule);

  // ---- mention_spam ----
  rule = await mkOk({ name: 'Mentions', trigger: 'mention_spam', mention_limit: 2, actions: [{ type: 'block', message: 'Too many mentions.' }] });
  assert.equal(rule.mention_limit, 2);
  await blocked(carol, '@bob @dave @erin hello', gen.id, 'Too many mentions.');
  await passes(carol, '@bob @dave hello'); await passes(carol, '@bob @bob @bob @bob'); await passes(carol, '@everyone @here');
  await blocked(carol, '@everyone @here @bob', gen.id, 'Too many mentions.');
  await blocked(carol, `<@&${alpha.id}> <@&${beta.id}> @bob`, gen.id, 'Too many mentions.');
  await passes(carol, '@nobody @ghost @phantom @spirit'); await passes(carol, 'no mentions at all');
  await drop(rule);

  // ---- disabled rules do nothing, enabling turns them on ----
  rule = await mkOk({ name: 'Toggle', enabled: false, keywords: ['toggled'] });
  await passes(carol, 'toggled while off');
  assert.equal((await pa(alice, rule.id, { enabled: true })).status, 200); await blocked(carol, 'toggled while on');
  assert.equal((await pa(alice, rule.id, { enabled: false })).status, 200); await passes(carol, 'toggled off again');
  await drop(rule);

  // ---- exemptions ----
  const gm = await passes(alice, 'start of an exempt thread', exch.id);
  const gt = await passes(alice, 'start of a regular thread', gen.id);
  const th1 = await call('POST', `/api/channels/${exch.id}/messages/${gm.id}/threads`, { token: alice.token, body: { name: 'inside exempt' } });
  const th2 = await call('POST', `/api/channels/${gen.id}/messages/${gt.id}/threads`, { token: alice.token, body: { name: 'inside regular' } });
  assert.equal(th1.status, 201, 'threads feature works: ' + JSON.stringify(th1.body)); assert.equal(th2.status, 201);
  rule = await mkOk({ name: 'Exempt', keywords: ['taboo'], exempt_roles: [trusted.id], exempt_channels: [exch.id] });
  assert.deepEqual(rule.exempt_roles, [trusted.id]); assert.deepEqual(rule.exempt_channels, [exch.id]);
  await blocked(carol, 'a taboo word'); await blocked(erin, 'a taboo word');
  await passes(alice, 'taboo from the owner'); await passes(bob, 'taboo from a manage_guild holder'); await passes(dave, 'taboo from the exempt role');
  await passes(carol, 'taboo in the exempt channel', exch.id);
  await passes(carol, 'taboo in a thread of the exempt channel', th1.body.id);
  await blocked(carol, 'taboo in a thread of a regular channel', th2.body.id);
  assert.equal((await say(erin, voice.id, 'taboo')).status, 400, 'voice channels have no messages');
  const edit = await passes(carol, 'harmless text');
  r = await call('PATCH', `/api/channels/${gen.id}/messages/${edit.id}`, { token: carol.token, body: { content: 'now a taboo word' } });
  assert.equal(r.status, 200, 'edits are not checked: ' + JSON.stringify(r.body));
  await drop(rule);

  // ---- alert: decoration, channel, flagged vs blocked ----
  rule = await mkOk({ name: 'Flagger', keywords: ['sketchy'], actions: [{ type: 'alert', channel_id: alerts.id }] });
  w.bus.clear();
  const flagged = await passes(carol, 'something sketchy');
  assert.ok(flagged.id && flagged.content === 'something sketchy', 'alert-only rules let the message through');
  let ah = (await history(alerts.id)); assert.equal(ah.length, 1, 'one alert in the alert channel');
  const al = ah[0];
  assert.equal(al.channel_id, alerts.id); assert.equal(al.author.id, carol.id, 'the author is the offender');
  assert.equal(al.automod_alert.rule_id, rule.id); assert.equal(al.automod_alert.rule_name, 'Flagger'); assert.equal(al.automod_alert.user.id, carol.id); assert.equal(al.automod_alert.user.username, 'carol');
  assert.equal(al.automod_alert.channel_id, gen.id, 'channel_id is where the offender wrote'); assert.equal(al.automod_alert.content, 'something sketchy'); assert.equal(al.automod_alert.blocked, false, 'flagged, not blocked');
  const mcs = w.seen((p) => p.t === 'MESSAGE_CREATE');
  assert.ok(mcs.some((p) => p.d.channel_id === alerts.id && p.d.automod_alert), 'the alert is dispatched, decorated'); assert.ok(mcs.some((p) => p.d.id === flagged.id), 'and so is the original');
  assert.equal(count('SELECT COUNT(*) AS n FROM automod_alerts WHERE message_id = ?', al.id), 1, 'automod_alerts records it');
  assert.ok(!(await passes(carol, 'nothing wrong here')).automod_alert, 'ordinary messages carry no alert'); assert.equal((await history(alerts.id)).length, 1, 'no alert for clean messages');
  await drop(rule);
  rule = await mkOk({ name: 'Both', keywords: ['shady'], actions: [{ type: 'alert', channel_id: alerts.id }, { type: 'block', message: 'Stopped.' }] });
  const beforeShady = (await history(gen.id)).length;
  await blocked(carol, 'very shady indeed', gen.id, 'Stopped.');
  assert.equal((await history(gen.id)).length, beforeShady, 'nothing was stored in the channel');
  ah = await history(alerts.id); assert.equal(ah.length, 2, 'the block still raises its alert');
  const al2 = ah.find((m) => m.automod_alert.rule_name === 'Both');
  assert.equal(al2.automod_alert.blocked, true); assert.equal(al2.automod_alert.content, 'very shady indeed'); assert.equal(al2.author.id, carol.id);
  assert.equal((await say(carol, alerts.id, 'shady in the alert channel')).status, 400, 'typing in the alert channel is checked like anywhere else');
  await drop(rule);

  // ---- rules apply in creation order ----
  const early = await mkOk({ name: 'Early', keywords: ['zebra'], actions: [{ type: 'alert', channel_id: alerts.id }] });
  const late = await mkOk({ name: 'Late', keywords: ['zebra'], actions: [{ type: 'block', message: 'Late says no.' }] });
  await blocked(carol, 'a zebra', gen.id, 'Late says no.');
  assert.ok((await history(alerts.id)).some((m) => m.automod_alert.rule_id === early.id && m.automod_alert.content === 'a zebra'), 'the earlier rule also fired');
  const firstBlock = await mkOk({ name: 'Block A', keywords: ['yak'], actions: [{ type: 'block', message: 'A says no.' }] });
  await mkOk({ name: 'Block B', keywords: ['yak'], actions: [{ type: 'block', message: 'B says no.' }] });
  await blocked(carol, 'a yak', gen.id, 'A says no.');
  for (const x of (await call('GET', rulesUrl, { token: alice.token })).body) await drop(x);
  void firstBlock; void late;

  // ---- timeout action ----
  rule = await mkOk({ name: 'Timer', keywords: ['trouble'], actions: [{ type: 'timeout', seconds: 120 }, { type: 'block', message: 'Cool off.' }] });
  w.bus.clear();
  await blocked(timmy, 'looking for trouble', gen.id, 'Cool off.');
  const mu = w.seen((p) => p.t === 'GUILD_MEMBER_UPDATE' && p.d.user_id === timmy.id)[0];
  assert.ok(mu && mu.guild_id === g.id && mu.d.guild_id === g.id, 'GUILD_MEMBER_UPDATE goes to the guild');
  const left = Date.parse(mu.d.timeout_until) - Date.now(); assert.ok(left > 100000 && left <= 121000, 'timeout_until is about 120 s ahead: ' + mu.d.timeout_until);
  await C.next((f) => f.t === 'GUILD_MEMBER_UPDATE' && f.d.user_id === timmy.id);
  assert.equal(count('SELECT COUNT(*) AS n FROM timeouts WHERE guild_id = ? AND user_id = ?', g.id, timmy.id), 1, 'the timeouts table has the row');
  const t2 = await say(timmy, gen.id, 'am I allowed to talk'); assert.equal(t2.status, 403); assert.equal(t2.body.error, 'timed_out', 'the timeout is real');
  assert.ok((await w.stream(erin)).ready.d.guilds.find((x) => x.id === g.id).timeouts[timmy.id], 'guildExtras timeouts show it');
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/${timmy.id}/timeout`, { token: alice.token })).status, 204);
  await drop(rule);
  rule = await mkOk({ name: 'Timer only', keywords: ['trouble'], actions: [{ type: 'timeout', seconds: 60 }] });
  w.bus.clear();
  const solo = await say(timmy, gen.id, 'trouble again');
  assert.ok([201, 403].includes(solo.status), 'a timeout-only rule: the message itself may pass or not (' + solo.status + ')');
  assert.ok(w.seen((p) => p.t === 'GUILD_MEMBER_UPDATE' && p.d.user_id === timmy.id && p.d.timeout_until).length >= 1, 'but the member is timed out');
  assert.equal((await say(timmy, gen.id, 'again after')).body.error, 'timed_out');
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/members/${timmy.id}/timeout`, { token: alice.token })).status, 204);
  w.bus.clear();
  await passes(alice, 'trouble from the owner');
  assert.equal(w.seen((p) => p.t === 'GUILD_MEMBER_UPDATE').length, 0, 'exempt members are never timed out');
  await drop(rule);

  // ---- cleanup with the guild ----
  rule = await mkOk({ name: 'Last', keywords: ['gone'], actions: [{ type: 'alert', channel_id: alerts.id }] });
  await passes(carol, 'gone');
  assert.ok(count('SELECT COUNT(*) AS n FROM automod_alerts') > 0);
  assert.equal(app.store.deleteGuild(g.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM automod_rules WHERE guild_id = ?', g.id), 0, 'deleting the guild removes its rules');
  assert.equal(count('SELECT COUNT(*) AS n FROM automod_alerts'), 0, 'and the alerts');

  console.log('w4-automod check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
