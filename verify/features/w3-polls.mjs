// Acceptance check for FEATURES.md 3.15.13, polls and forwarding.
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, uid } from './_kit.mjs';

const dir = tmpDir('w3-polls');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['polls', 'forward'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Votes', bob, carol);
  const g2 = await w.guild(alice, 'Annex', bob);
  const ch = g.general.id; const second = await w.channel(alice, g.id, 'second');
  const A = await w.stream(alice); const B = await w.stream(bob); const E = await w.stream(eve);
  const toMs = (v) => (typeof v === 'number' ? v : Date.parse(v));
  const poll = (u, body, cid = ch) => w.send(u, cid, '', { poll: body });
  const vote = (u, mid, answer_ids, cid = ch) => call('PUT', `/api/channels/${cid}/messages/${mid}/poll/votes`, { token: u.token, body: { answer_ids } });
  const unvote = (u, mid, cid = ch) => call('DELETE', `/api/channels/${cid}/messages/${mid}/poll/votes`, { token: u.token });
  const fresh = async (cid = ch, extra = {}) => (await poll(alice, { question: 'Lunch?', answers: ['Pizza', 'Sushi', 'Soup'], duration_hours: 1, multiselect: false, ...extra }, cid)).body;
  const reread = async (mid, u = alice) => (await call('GET', `/api/channels/${ch}/messages?limit=100`, { token: u.token })).body.find((x) => x.id === mid);

  // ---- creating a poll ----
  const t0 = Date.now();
  let r = await poll(alice, { question: 'Lunch?', answers: ['Pizza', 'Sushi', 'Soup'], duration_hours: 1, multiselect: false });
  assert.equal(r.status, 201, 'a poll may have empty content: ' + JSON.stringify(r.body));
  const p1 = r.body;
  assert.equal(p1.content, ''); assert.equal(p1.poll.question, 'Lunch?'); assert.strictEqual(p1.poll.multiselect, false); assert.strictEqual(p1.poll.closed, false);
  assert.deepEqual(p1.poll.answers, [{ id: 0, text: 'Pizza', votes: 0, voters: [] }, { id: 1, text: 'Sushi', votes: 0, voters: [] }, { id: 2, text: 'Soup', votes: 0, voters: [] }]);
  assert.ok(Math.abs(toMs(p1.poll.expires_at) - (t0 + 3600000)) < 120000, 'expires_at is now plus duration_hours');
  r = await poll(alice, { question: 'Defaults?', answers: ['yes', 'no'] });
  assert.equal(r.status, 201); assert.ok(Math.abs(toMs(r.body.poll.expires_at) - (t0 + 24 * 3600000)) < 120000, 'default duration is 24 hours'); assert.strictEqual(r.body.poll.multiselect, false);
  assert.equal((await poll(alice, { question: 'Long?', answers: ['a', 'b'], duration_hours: 168 })).status, 201, '168 hours is the maximum');
  assert.equal((await poll(alice, { question: 'q'.repeat(300), answers: ['x'.repeat(55)] })).status, 201, 'limits are inclusive');
  const ten = await poll(alice, { question: 'Ten', answers: Array.from({ length: 10 }, (_, i) => 'a' + i) });
  assert.equal(ten.status, 201); assert.equal(ten.body.poll.answers[9].id, 9);
  const plain = await w.msg(bob, ch, 'not a poll');
  assert.ok(!plain.poll, 'ordinary messages carry no poll');
  w.bus.clear();
  const live = await fresh();
  const mc = w.seen((p) => p.t === 'MESSAGE_CREATE' && p.d.id === live.id)[0];
  assert.ok(mc && mc.guild_id === g.id && mc.d.poll.answers.length === 3, 'MESSAGE_CREATE carries the poll');
  await B.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === live.id);

  // ---- invalid polls ----
  const badPoll = async (body) => { const x = await poll(alice, body); assert.equal(x.status, 400, JSON.stringify(body)); assert.equal(x.body.error, 'invalid_poll', JSON.stringify(body)); };
  await badPoll({ question: '', answers: ['a'] });
  await badPoll({ question: 'q'.repeat(301), answers: ['a'] });
  await badPoll({ question: 'Q', answers: [] });
  await badPoll({ question: 'Q', answers: Array.from({ length: 11 }, (_, i) => 'a' + i) });
  await badPoll({ question: 'Q', answers: [''] });
  await badPoll({ question: 'Q', answers: ['x'.repeat(56)] });
  await badPoll({ question: 'Q', answers: 'nope' });
  await badPoll({ question: 'Q', answers: ['a'], duration_hours: 0 });
  await badPoll({ question: 'Q', answers: ['a'], duration_hours: 169 });
  await badPoll({ question: 'Q', answers: ['a'], duration_hours: 1.5 });
  await badPoll('a poll');

  // ---- voting ----
  assert.equal((await call('PUT', `/api/channels/${ch}/messages/${live.id}/poll/votes`, { body: { answer_ids: [0] } })).status, 401);
  assert.equal((await vote(eve, live.id, [0])).status, 404, 'outsiders cannot vote');
  let res = await vote(bob, live.id, [5]); assert.equal(res.status, 400); assert.equal(res.body.error, 'invalid_vote', 'no such answer');
  assert.equal((await vote(bob, live.id, [-1])).body.error, 'invalid_vote'); assert.equal((await vote(bob, live.id, ['x'])).body.error, 'invalid_vote');
  assert.equal((await vote(bob, live.id, [0, 1])).status, 400, 'two answers without multiselect');
  assert.equal((await reread(live.id)).poll.answers[0].votes, 0, 'rejected votes count for nothing');
  w.bus.clear();
  assert.equal((await vote(bob, live.id, [1])).status, 204);
  const up = w.seen((p) => p.t === 'MESSAGE_UPDATE' && p.d.id === live.id)[0];
  assert.ok(up && up.guild_id === g.id && up.d.poll.answers[1].votes === 1 && up.d.poll.answers[1].voters.length === 1 && uid(up.d.poll.answers[1].voters[0]) === bob.id, 'MESSAGE_UPDATE with the new tally');
  await A.next((f) => f.t === 'MESSAGE_UPDATE' && f.d.id === live.id && f.d.poll.answers[1].votes === 1);
  await E.none((f) => f.t === 'MESSAGE_UPDATE', 300);
  assert.equal((await vote(carol, live.id, [1])).status, 204);
  let cur = (await reread(live.id)).poll;
  assert.equal(cur.answers[1].votes, 2); assert.deepEqual(cur.answers[1].voters.map(String).sort(), [bob.id, carol.id].sort());
  assert.equal((await vote(bob, live.id, [2])).status, 204, 'voting again changes the vote');
  cur = (await reread(live.id)).poll;
  assert.equal(cur.answers[1].votes, 1); assert.equal(cur.answers[2].votes, 1); assert.deepEqual(cur.answers[2].voters.map(String), [bob.id], 'one vote per user without multiselect');
  w.bus.clear();
  assert.equal((await unvote(carol, live.id)).status, 204);
  assert.ok(w.seen((p) => p.t === 'MESSAGE_UPDATE' && p.d.id === live.id).length >= 1, 'removing a vote dispatches too');
  cur = (await reread(live.id)).poll;
  assert.equal(cur.answers[1].votes, 0); assert.equal(cur.answers[2].votes, 1, 'only the caller vote was removed');

  // ---- multiselect ----
  const multi = await fresh(ch, { multiselect: true });
  assert.strictEqual(multi.poll.multiselect, true);
  assert.equal((await vote(bob, multi.id, [0, 2])).status, 204);
  cur = (await reread(multi.id)).poll;
  assert.equal(cur.answers[0].votes, 1); assert.equal(cur.answers[2].votes, 1); assert.equal(cur.answers[1].votes, 0);
  assert.equal((await vote(bob, multi.id, [0, 7])).body.error, 'invalid_vote');

  // ---- closing ----
  assert.equal((await call('POST', `/api/channels/${ch}/messages/${live.id}/poll/close`, { token: bob.token })).status, 403, 'only the author closes it');
  assert.equal((await call('POST', `/api/channels/${ch}/messages/${live.id}/poll/close`, { token: eve.token })).status, 404);
  w.bus.clear();
  res = await call('POST', `/api/channels/${ch}/messages/${live.id}/poll/close`, { token: alice.token });
  assert.ok(res.status >= 200 && res.status < 300, 'author closes early: ' + res.status);
  assert.strictEqual((await reread(live.id)).poll.closed, true);
  assert.ok(w.seen((p) => p.t === 'MESSAGE_UPDATE' && p.d.id === live.id && p.d.poll.closed === true).length >= 1, 'closing dispatches an update');
  res = await vote(carol, live.id, [0]); assert.equal(res.status, 400); assert.equal(res.body.error, 'poll_closed');
  assert.equal((await reread(live.id)).poll.answers[0].votes, 0, 'closed polls keep their tally');
  assert.equal((await reread(live.id)).poll.answers[2].votes, 1);

  // ---- voter list is capped at 100 ----
  const g3 = await w.guild(alice, 'Crowd');
  const big = (await poll(alice, { question: 'Everyone?', answers: ['yes', 'no'] }, g3.general.id)).body;
  const code = (await call('POST', `/api/guilds/${g3.id}/invites`, { token: alice.token })).body.code;
  const crowd = [];
  for (let i = 0; i < 101; i += 12) {
    const batch = await Promise.all(Array.from({ length: Math.min(12, 101 - i) }, (_, k) => w.reg('voter' + (i + k))));
    await Promise.all(batch.map((u) => call('POST', `/api/invites/${code}`, { token: u.token })));
    crowd.push(...batch);
  }
  for (let i = 0; i < crowd.length; i += 12) await Promise.all(crowd.slice(i, i + 12).map(async (u) => assert.equal((await vote(u, big.id, [0], g3.general.id)).status, 204)));
  const bigNow = (await call('GET', `/api/channels/${g3.general.id}/messages?limit=10`, { token: alice.token })).body.find((x) => x.id === big.id).poll;
  assert.equal(bigNow.answers[0].votes, 101, 'every vote is counted'); assert.equal(bigNow.answers[0].voters.length, 100, 'voters lists the first 100 only');

  // ---- forwarding ----
  const orig = await w.msg(alice, ch, 'original words worth sharing');
  const target = (await call('GET', `/api/guilds/${g2.id}/channels`, { token: bob.token })).body[0];
  w.bus.clear();
  const fw = (u, channel_id, message_id, cid) => w.send(u, cid, '', { forward: { channel_id, message_id } });
  r = await fw(bob, ch, orig.id, target.id);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.content, 'original words worth sharing', 'the content is copied'); assert.equal(r.body.author.id, bob.id, 'the forwarder is the author');
  assert.equal(r.body.channel_id, target.id);
  const ff = r.body.forwarded_from;
  assert.ok(ff && ff.channel_id === ch && ff.guild_id === g.id && ff.message_id === orig.id && uid(ff.author) === alice.id, 'forwarded_from points back at the source');
  const fmc = w.seen((p) => p.t === 'MESSAGE_CREATE' && p.d.id === r.body.id)[0];
  assert.ok(fmc && fmc.guild_id === g2.id && fmc.d.forwarded_from.message_id === orig.id, 'dispatched to the target guild only');
  assert.strictEqual(plain.forwarded_from, null, 'ordinary messages have forwarded_from null');
  assert.equal((await call('PATCH', `/api/channels/${ch}/messages/${orig.id}`, { token: alice.token, body: { content: 'edited later' } })).status, 200);
  const copy = (await call('GET', `/api/channels/${target.id}/messages`, { token: bob.token })).body.find((x) => x.id === r.body.id);
  assert.equal(copy.content, 'original words worth sharing', 'the copy does not follow later edits'); assert.equal(copy.forwarded_from.message_id, orig.id);
  const within = await fw(carol, ch, orig.id, second.id);
  assert.equal(within.status, 201, 'forwarding inside a guild'); assert.equal(within.body.forwarded_from.guild_id, g.id);
  // 404s: unreadable or missing source, inaccessible target
  assert.equal((await fw(carol, target.id, r.body.id, second.id)).status, 404, 'source in a guild the caller is not in');
  assert.equal((await fw(eve, ch, orig.id, second.id)).status, 404, 'outsiders cannot forward');
  assert.equal((await fw(bob, ch, '999999999999999999', target.id)).status, 404, 'unknown message');
  assert.equal((await fw(bob, '123456789', orig.id, target.id)).status, 404, 'unknown source channel');
  assert.equal((await fw(carol, ch, orig.id, target.id)).status, 404, 'carol cannot post in the target');
  assert.equal((await call('DELETE', `/api/channels/${ch}/messages/${orig.id}`, { token: alice.token })).status, 204);
  assert.ok((await call('GET', `/api/channels/${target.id}/messages`, { token: bob.token })).body.some((x) => x.id === r.body.id), 'deleting the source keeps the copy');

  console.log('w3-polls check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
