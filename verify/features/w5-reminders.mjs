// Acceptance check for FEATURES.md 3.20: message reminders.
import path from 'node:path';
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sleep } from './_kit.mjs';

const dir = tmpDir('reminders');
const dbFile = path.join(dir, 'kith.db');
const FEATURES = ['dms', 'relationships', 'moderation', 'overwrites', 'reminders'];
const CONFIG = { reminders: { minLeadSeconds: 0, sweepMs: 100 } };
let app; let w;
try {
  app = createApp({ dbFile, dataDir: path.join(dir, 'data'), features: FEATURES, config: CONFIG });
  w = await world(app);
  let { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol');
  const g = await w.guild(alice, 'Porch', bob);
  const general = g.general;
  const as = (u) => ({ token: u.token });
  const soon = (ms) => new Date(Date.now() + ms).toISOString();
  const post = async (u, channelId, content) => (await call('POST', `/api/channels/${channelId}/messages`, { ...as(u), body: { content } })).body;
  const remind = (u, channelId, messageId, remindAt) => call('PUT', `/api/users/@me/reminders/${channelId}/${messageId}`, { ...as(u), body: { remind_at: remindAt } });
  const list = async (u) => (await call('GET', '/api/users/@me/reminders', as(u))).body;
  const events = (u, t) => w.seen((e) => e.t === t && Array.isArray(e.user_ids) && e.user_ids.map(String).includes(u.id));
  await w.stream(alice); await w.stream(bob);

  const soup = await post(bob, general.id, 'bring the soup pot on friday');
  const elsewhere = await w.guild(carol, 'Attic');
  const attic = await post(carol, elsewhere.general.id, 'attic stuff');

  // ---- validation ----
  for (const [at, why] of [[undefined, 'none'], ['', 'empty'], ['whenever', 'not a date'], [soon(-60000), 'past'], [soon(366 * 86400 * 1000), 'over a year']]) {
    assert.equal((await remind(alice, general.id, soup.id, at)).body?.error, 'invalid_remind_at', why);
  }
  assert.equal((await remind(alice, general.id, '999999999', soon(60000))).status, 404, 'unknown message');
  const other = await w.channel(alice, g.id, 'other');
  assert.equal((await remind(alice, other.id, soup.id, soon(60000))).status, 404, 'message not in that channel');
  assert.equal((await remind(alice, elsewhere.general.id, attic.id, soon(60000))).status, 404, 'a channel you cannot see');
  assert.equal((await call('PUT', `/api/users/@me/reminders/${general.id}/${soup.id}`, { body: { remind_at: soon(60000) } })).status, 401, 'needs a token');
  assert.equal((await call('DELETE', '/api/users/@me/reminders/not-an-id', as(alice))).status, 404);

  // ---- set, move: only alice knows ----
  let r = await remind(alice, general.id, soup.id, soon(3600000));
  assert.equal(r.status, 200);
  assert.equal(r.body.message_id, soup.id);
  assert.equal(r.body.channel_id, general.id);
  assert.equal(r.body.due, false);
  assert.equal(r.body.message.content, 'bring the soup pot on friday', 'the reminder carries the message');
  assert.equal(events(alice, 'REMINDER_UPDATE').at(-1).d.message_id, soup.id, 'alice hears of it');
  r = await remind(alice, general.id, soup.id, soon(7200000));
  assert.equal((await list(alice)).length, 1, 'setting again moves the one reminder');
  assert.ok(Math.abs(Date.parse((await list(alice))[0].remind_at) - (Date.now() + 7200000)) < 5000, 'to the new time');
  assert.deepEqual(await list(bob), [], 'bob has none');
  assert.equal((await call('DELETE', `/api/users/@me/reminders/${soup.id}`, as(bob))).status, 404, 'bob cannot remove alice\'s');
  assert.equal((await w.stream(bob)).ready.d.reminders.length, 0, 'bob\'s READY has none');
  assert.deepEqual((await w.stream(alice)).ready.d.reminders.map((x) => x.message_id), [soup.id], 'alice\'s READY has hers');
  assert.ok(w.seen((e) => String(e.t).startsWith('REMINDER_')).every((e) => e.user_ids?.length === 1 && !e.guild_id && !e.channel_id), 'reminder events go to one person only');

  // ---- due: fires once, stays listed as due ----
  await remind(alice, general.id, soup.id, soon(300));
  await sleep(800);
  const fired = events(alice, 'REMINDER_DUE');
  assert.equal(fired.length, 1, 'fired once');
  assert.equal(fired[0].d.message.content, 'bring the soup pot on friday');
  assert.equal(fired[0].d.due, true);
  assert.equal((await list(alice))[0].due, true, 'listed as due');
  assert.equal((await w.stream(alice)).ready.d.reminders[0].due, true, 'and due in READY, for whoever was away');
  await sleep(400);
  assert.equal(events(alice, 'REMINDER_DUE').length, 1, 'never fired twice');
  // a due one is listed before upcoming ones
  const later = await post(bob, general.id, 'and the ladle');
  await remind(alice, general.id, later.id, soon(3600000));
  assert.deepEqual((await list(alice)).map((x) => [x.message_id, x.due]), [[soup.id, true], [later.id, false]], 'due first');

  // ---- snooze puts it back in line, and it fires again ----
  r = await remind(alice, general.id, soup.id, soon(300));
  assert.equal(r.body.due, false, 'snoozed');
  await sleep(800);
  assert.equal(events(alice, 'REMINDER_DUE').length, 2, 'fires again after a snooze');

  // ---- done ----
  assert.equal((await call('DELETE', `/api/users/@me/reminders/${soup.id}`, as(alice))).status, 204);
  assert.equal(events(alice, 'REMINDER_DELETE').at(-1).d.message_id, soup.id);
  assert.deepEqual((await list(alice)).map((x) => x.message_id), [later.id]);
  assert.equal((await call('DELETE', `/api/users/@me/reminders/${soup.id}`, as(alice))).status, 404, 'already done');

  // ---- out of reach when due: dropped, nothing revealed ----
  const secret = await w.channel(alice, g.id, 'secret');
  const hush = await post(alice, secret.id, 'the surprise is on saturday');
  assert.equal((await remind(bob, secret.id, hush.id, soon(400))).status, 200);
  assert.ok((await call('PUT', `/api/channels/${secret.id}/overwrites/${bob.id}`, { ...as(alice), body: { type: 'member', allow: [], deny: ['view_channel'] } })).status < 300);
  assert.deepEqual(await list(bob), [], 'a reminder on a message bob cannot see is not listed');
  await sleep(900);
  assert.equal(events(bob, 'REMINDER_DUE').length, 0, 'it does not fire');
  assert.equal(events(bob, 'REMINDER_DELETE').at(-1)?.d.message_id, hush.id, 'it is dropped');
  assert.ok(!JSON.stringify(events(bob, 'REMINDER_DELETE')).includes('surprise'), 'without the text');
  assert.ok((await call('DELETE', `/api/channels/${secret.id}/overwrites/${bob.id}`, as(alice))).status < 300);
  assert.deepEqual(await list(bob), [], 'and stays gone when access returns');

  // ---- deleting the message deletes the reminder ----
  const brief = await post(bob, general.id, 'short lived');
  await remind(alice, general.id, brief.id, soon(3600000));
  assert.ok((await call('DELETE', `/api/channels/${general.id}/messages/${brief.id}`, as(bob))).status < 300);
  assert.equal((await list(alice)).some((x) => x.message_id === brief.id), false);
  assert.ok(app.store.db, 'the store exposes its database');
  assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM message_reminders WHERE message_id = ?').get(BigInt(brief.id)).n, 0, 'the row is gone');

  // ---- DMs too ----
  const dm = (await call('POST', '/api/dms', { ...as(alice), body: { user_id: bob.id } })).body;
  const dmMsg = await post(bob, dm.id, 'call me back');
  assert.equal((await remind(alice, dm.id, dmMsg.id, soon(3600000))).status, 200, 'a DM message can have a reminder');

  // ---- the cap: only reminders alice can see count ----
  const shed = await w.guild(bob, 'Shed', alice);
  const shedMsg = await post(bob, shed.general.id, 'shed talk');
  assert.equal((await remind(alice, shed.general.id, shedMsg.id, soon(3600000))).status, 200);
  assert.ok((await call('DELETE', `/api/guilds/${shed.id}/members/${alice.id}`, as(bob))).status < 300, 'bob removes alice from the shed');
  assert.equal((await list(alice)).some((x) => x.message_id === shedMsg.id), false, 'her shed reminder is out of sight');
  const have = (await list(alice)).length;
  for (let i = have; i < 100; i++) {
    const m = await post(alice, other.id, 'n' + i);
    assert.equal((await remind(alice, other.id, m.id, soon(3600000))).status, 200);
  }
  const extra = await post(alice, other.id, 'one too many');
  assert.equal((await remind(alice, other.id, extra.id, soon(3600000))).body?.error, 'limit_reached');
  assert.equal((await remind(alice, dm.id, dmMsg.id, soon(5000000))).status, 200, 'moving one at the cap is fine');

  // ---- rows out of reach never pile up: at the ceiling they are cleared before a new one is set ----
  const sdb = app.store.db;
  sdb.exec('PRAGMA foreign_keys = OFF'); // 500 rows on messages carol cannot reach (ids that are no message at all)
  const ins = sdb.prepare('INSERT INTO message_reminders (user_id, message_id, channel_id, remind_at, created_at, due) VALUES (?, ?, ?, ?, ?, 1)');
  for (let i = 0; i < 500; i++) ins.run(carol.id, 900000000000n + BigInt(i), general.id, Date.now(), Date.now());
  sdb.exec('PRAGMA foreign_keys = ON');
  const rows = () => sdb.prepare('SELECT COUNT(*) AS n FROM message_reminders WHERE user_id = ?').get(carol.id).n;
  assert.equal(rows(), 500);
  assert.deepEqual(await list(carol), [], 'none of them are listed');
  assert.equal((await remind(carol, elsewhere.general.id, attic.id, soon(3600000))).status, 200, 'carol can still set one');
  assert.equal(rows(), 1, 'and the rows out of reach are gone');

  // ---- due while the server was down: fires at start ----
  const nap = await post(bob, general.id, 'water the plants');
  await remind(bob, general.id, nap.id, soon(500));
  await w.closeStreams(); app.close(); app = null;
  await sleep(900);
  app = createApp({ dbFile, dataDir: path.join(dir, 'data'), features: FEATURES, config: CONFIG });
  w = await world(app); call = w.call;
  await sleep(400);
  const back = (await list(bob)).find((x) => x.message_id === nap.id);
  assert.ok(back && back.due === true, 'a reminder due during downtime has fired: ' + JSON.stringify(back));
  assert.equal((await w.stream(bob)).ready.d.reminders.find((x) => x.message_id === nap.id)?.due, true, 'and READY says so');

  console.log('reminders check passed');
} finally {
  await w?.closeStreams();
  app?.close?.();
  rmDir(dir);
}
