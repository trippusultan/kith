// Acceptance check for FEATURES.md 3.18 (revision 7): private notes, saved messages, mentions inbox, voice status.
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, isDispatch } from './_kit.mjs';

const dir = tmpDir('personal');
let app; let w;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['dms', 'mentions', 'moderation', 'overwrites', 'inbox', 'notes', 'voice'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave_x');
  const g = await w.guild(alice, 'Porch', bob, carol);
  const other = await w.guild(dave, 'Shed', bob);
  const secret = await w.channel(alice, g.id, 'secret');
  const as = (u) => ({ token: u.token });

  // ---- notes: only ever the author's ----
  let r = await call('PUT', `/api/users/@me/notes/${carol.id}`, { ...as(bob), body: { note: '  met at the fair  ' } });
  assert.equal(r.status, 200); assert.equal(r.body.note, 'met at the fair', 'a note is trimmed');
  assert.equal((await call('GET', `/api/users/@me/notes/${carol.id}`, as(bob))).body.note, 'met at the fair');
  assert.equal((await call('GET', `/api/users/@me/notes/${carol.id}`, as(alice))).body.note, '', 'another person sees no note');
  assert.deepEqual((await call('GET', '/api/users/@me/notes', as(carol))).body, {}, 'the person noted sees nothing');
  assert.equal((await call('PUT', `/api/users/@me/notes/${carol.id}`, { ...as(bob), body: { note: 'x'.repeat(257) } })).body.error, 'invalid_note');
  assert.equal((await call('PUT', `/api/users/@me/notes/${carol.id}`, { ...as(bob), body: { note: 5 } })).body.error, 'invalid_note');
  assert.equal((await call('PUT', '/api/users/@me/notes/999999', { ...as(bob), body: { note: 'hi' } })).status, 404);
  const bobStream = await w.stream(bob);
  assert.deepEqual(bobStream.ready.d.notes, { [carol.id]: 'met at the fair' }, 'READY carries your own notes');
  const carolStream = await w.stream(carol);
  assert.equal(JSON.stringify(carolStream.ready.d).includes('met at the fair'), false, 'and nobody else\'s READY mentions them');
  await call('PUT', `/api/users/@me/notes/${carol.id}`, { ...as(bob), body: { note: 'now' } });
  const noteEvents = w.seen((e) => e.t === 'NOTE_UPDATE');
  assert.ok(noteEvents.length > 0 && noteEvents.every((e) => JSON.stringify(e.user_ids) === JSON.stringify([bob.id])), 'NOTE_UPDATE goes to the author only');
  await call('PUT', `/api/users/@me/notes/${carol.id}`, { ...as(bob), body: { note: '' } });
  assert.deepEqual((await call('GET', '/api/users/@me/notes', as(bob))).body, {}, 'an empty note deletes it');

  // ---- saved messages ----
  const m1 = await w.msg(alice, g.general.id, 'the key is under the mat');
  const m2 = await w.msg(alice, secret.id, 'secret plans');
  const m3 = await w.msg(dave, other.general.id, 'shed stuff');
  assert.equal((await call('PUT', `/api/users/@me/saved/${g.general.id}/${m1.id}`, as(bob))).status, 204);
  assert.equal((await call('PUT', `/api/users/@me/saved/${secret.id}/${m2.id}`, as(bob))).status, 204);
  assert.equal((await call('PUT', `/api/users/@me/saved/${other.general.id}/${m3.id}`, as(bob))).status, 204);
  assert.equal((await call('PUT', `/api/users/@me/saved/${other.general.id}/${m3.id}`, as(carol))).status, 404, 'you cannot save what you cannot see');
  assert.equal((await call('PUT', `/api/users/@me/saved/${g.general.id}/${m3.id}`, as(bob))).status, 404, 'the message must be in that channel');
  assert.equal((await call('PUT', `/api/users/@me/saved/${g.general.id}/${m1.id}`, as(bob))).status, 204, 'saving twice is fine');
  let saved = (await call('GET', '/api/users/@me/saved', as(bob))).body;
  assert.deepEqual(saved.map((m) => m.id), [m3.id, m2.id, m1.id], 'newest saved first, each once');
  assert.equal(saved[2].content, 'the key is under the mat', 'saved entries are full messages');
  assert.deepEqual((await call('GET', '/api/users/@me/saved', as(carol))).body, [], 'saves are per person');
  // losing access hides the save; getting it back shows it again
  await call('PUT', `/api/channels/${secret.id}/overwrites/${g.id}`, { ...as(alice), body: { type: 'everyone', allow: [], deny: ['view_channel'] } });
  saved = (await call('GET', '/api/users/@me/saved', as(bob))).body;
  assert.deepEqual(saved.map((m) => m.id), [m3.id, m1.id], 'a channel made private drops out of your saves');
  assert.equal(JSON.stringify(saved).includes('secret plans'), false);
  await call('DELETE', `/api/guilds/${other.id}/members/@me`, as(bob));
  assert.deepEqual((await call('GET', '/api/users/@me/saved', as(bob))).body.map((m) => m.id), [m1.id], 'so does a space you left');
  await call('DELETE', `/api/channels/${secret.id}/overwrites/${g.id}`, as(alice));
  assert.deepEqual((await call('GET', '/api/users/@me/saved', as(bob))).body.map((m) => m.id), [m2.id, m1.id], 'and access back brings it back');
  await call('DELETE', `/api/channels/${g.general.id}/messages/${m1.id}`, as(alice));
  assert.deepEqual((await call('GET', '/api/users/@me/saved', as(bob))).body.map((m) => m.id), [m2.id], 'a deleted message leaves your saves');
  assert.equal((await call('DELETE', `/api/users/@me/saved/${m2.id}`, as(bob))).status, 204);
  assert.deepEqual((await call('GET', '/api/users/@me/saved', as(bob))).body, []);
  assert.equal((await call('DELETE', '/api/users/@me/saved/notanid', as(bob))).status, 404);
  assert.ok(w.seen((e) => e.t === 'SAVED_UPDATE').every((e) => JSON.stringify(e.user_ids) === JSON.stringify([bob.id])), 'SAVED_UPDATE goes to the saver only');
  const m4 = await w.msg(alice, g.general.id, 'keep me');
  await call('PUT', `/api/users/@me/saved/${g.general.id}/${m4.id}`, as(bob));
  const bob2 = await w.stream(bob);
  assert.deepEqual(bob2.ready.d.saved_ids, [m4.id], 'READY lists your saved ids');

  // ---- mentions inbox ----
  const roleR = await call('POST', `/api/guilds/${g.id}/roles`, { ...as(alice), body: { name: 'cooks', permissions: [] } });
  await call('PUT', `/api/guilds/${g.id}/members/${carol.id}/roles/${roleR.body.id}`, as(alice));
  const direct = await w.msg(alice, g.general.id, 'hey @carol look');
  const viaRole = await w.msg(alice, g.general.id, `dinner <@&${roleR.body.id}>`);
  const everyone = await w.msg(alice, g.general.id, '@everyone meeting at six');
  await w.msg(bob, g.general.id, '@everyone from bob does not count'); // bob lacks manage_messages
  await w.msg(alice, g.general.id, 'no mention of @carolyn here');
  const hidden = await w.msg(alice, secret.id, 'psst @carol');
  await w.msg(carol, g.general.id, 'talking about myself @carol');
  let inbox = (await call('GET', '/api/users/@me/mentions', as(carol))).body;
  assert.deepEqual(inbox.messages.map((m) => m.id), [hidden.id, everyone.id, viaRole.id, direct.id], 'direct, role and @everyone mentions, newest first');
  assert.equal(inbox.next, null, 'nothing older');
  assert.deepEqual((await call('GET', '/api/users/@me/mentions', as(bob))).body.messages.map((m) => m.id), [everyone.id], 'bob only gets @everyone');
  await call('PUT', `/api/channels/${secret.id}/overwrites/${g.id}`, { ...as(alice), body: { type: 'everyone', allow: [], deny: ['view_channel'] } });
  inbox = (await call('GET', '/api/users/@me/mentions', as(carol))).body;
  assert.equal(inbox.messages.some((m) => m.id === hidden.id), false, 'a mention in a channel you lost drops out');
  const page1 = (await call('GET', '/api/users/@me/mentions?limit=2', as(carol))).body;
  assert.deepEqual(page1.messages.map((m) => m.id), [everyone.id, viaRole.id]);
  assert.equal(page1.next, viaRole.id, 'a full page says where the next starts');
  const page2 = (await call('GET', `/api/users/@me/mentions?limit=2&before=${page1.next}`, as(carol))).body;
  assert.deepEqual(page2.messages.map((m) => m.id), [direct.id]);
  assert.equal((await call('DELETE', `/api/users/@me/mentions/${viaRole.id}`, as(carol))).status, 204);
  assert.deepEqual((await call('GET', '/api/users/@me/mentions', as(carol))).body.messages.map((m) => m.id), [everyone.id, direct.id], 'a dismissed mention stays gone');
  assert.equal((await call('DELETE', `/api/users/@me/mentions/${hidden.id}`, as(carol))).status, 404, 'you cannot probe a hidden message');
  assert.equal((await call('GET', '/api/users/@me/mentions?limit=abc', as(carol))).status, 200, 'a bad limit falls back to the default');

  // ---- voice channel status ----
  const vc = await w.channel(alice, g.id, 'hangout', 'voice');
  const set = (u, status) => call('PUT', `/api/channels/${vc.id}/voice-status`, { ...as(u), body: { status } });
  assert.equal((await set(bob, 'board games')).status, 403, 'you have to be in the channel');
  assert.equal((await set(alice, 'board games')).body.error, 'channel_empty', 'even a manager cannot set one on an empty channel');
  assert.equal((await call('PUT', `/api/channels/${g.general.id}/voice-status`, { ...as(alice), body: { status: 'x' } })).body.error, 'invalid_channel');
  assert.equal((await w.op(bob, 4, { channel_id: vc.id })).status < 300, true, 'bob joins');
  assert.equal((await set(bob, 'x'.repeat(101))).body.error, 'invalid_status');
  r = await set(bob, '  board games  ');
  assert.equal(r.status, 200); assert.equal(r.body.status, 'board games');
  const ev = w.seen((e) => e.t === 'VOICE_STATUS_UPDATE').at(-1);
  assert.equal(ev.d.status, 'board games'); assert.equal(ev.d.channel_id, vc.id);
  const carol2 = await w.stream(carol);
  assert.deepEqual(carol2.ready.d.voice_statuses, [{ channel_id: vc.id, guild_id: g.id, status: 'board games' }], 'READY carries statuses');
  assert.equal((await set(alice, 'cooking')).status, 200, 'a manager can change it while someone is in');
  // a private voice channel's status is not shown to people who cannot see it
  await call('PUT', `/api/channels/${vc.id}/overwrites/${g.id}`, { ...as(alice), body: { type: 'everyone', allow: [], deny: ['view_channel'] } });
  await call('PUT', `/api/channels/${vc.id}/overwrites/${bob.id}`, { ...as(alice), body: { type: 'member', allow: ['view_channel'], deny: [] } });
  const carol3 = await w.stream(carol);
  assert.deepEqual(carol3.ready.d.voice_statuses, [], 'a hidden channel\'s status stays hidden');
  await call('DELETE', `/api/channels/${vc.id}/overwrites/${g.id}`, as(alice));
  await w.op(bob, 4, { channel_id: null });
  const cleared = w.seen((e) => e.t === 'VOICE_STATUS_UPDATE').at(-1);
  assert.equal(cleared.d.status, null, 'the status clears when the channel empties');
  assert.deepEqual((await w.stream(carol)).ready.d.voice_statuses, []);
  assert.equal(isDispatch('READY')(carol3.ready), true);

  console.log('personal check passed');
} finally {
  await w?.closeStreams();
  app?.close?.();
  rmDir(dir);
}
