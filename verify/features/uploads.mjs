// Acceptance check for FEATURES.md 3.3 (uploads and emoji).
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, sleep, world, upload, PNG, GIF, JPG, WEBP, sameIds } from './_kit.mjs';

const dir = tmpDir('uploads'); const dir2 = tmpDir('uploads-sweep');
let app; let w; let app2;
const waitFor = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(50); } return false; };
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['uploads', 'emoji'] });
  w = await world(app);
  const { call, base } = w;
  const db = app.store.db;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol');
  const g = await w.guild(alice, 'Files', bob);
  const second = await w.channel(alice, g.id, 'second');
  const A = await w.stream(alice); const B = await w.stream(bob);
  const ch = g.general.id;
  const file = (id) => path.join(dir, 'uploads', id);
  const rows = (sql, ...p) => db.prepare(sql).all(...p);

  // ---- upload basics ----
  let r = await upload(base, alice.token, ch, [{ name: 'pic.png', data: PNG, type: 'image/png' }]);
  assert.equal(r.status, 201); assert.equal(r.body.length, 1);
  const att = r.body[0];
  assert.match(att.id, /^[0-9a-f]{32}$/, 'attachment id is 32 lowercase hex');
  assert.deepEqual(Object.keys(att).sort(), ['content_type', 'filename', 'id', 'size', 'url']);
  assert.equal(att.filename, 'pic.png'); assert.equal(att.content_type, 'image/png'); assert.equal(att.size, PNG.length);
  assert.equal(att.url, `/api/attachments/${att.id}/${encodeURIComponent('pic.png')}`, 'url shape');
  assert.ok(fs.existsSync(file(att.id)) && fs.statSync(file(att.id)).size === PNG.length, 'file stored under <dataDir>/uploads/<id>');

  // sniffing decides the type, not the claimed one or the extension
  r = await upload(base, alice.token, ch, [
    { name: 'liar.png', data: Buffer.from('plain text, not an image'), type: 'image/png' },
    { name: 'photo.txt', data: JPG, type: 'text/plain' },
    { name: 'anim.dat', data: GIF, type: 'application/x-foo' },
    { name: 'pic.bin', data: WEBP, type: 'application/octet-stream' },
  ]);
  assert.equal(r.status, 201); assert.equal(r.body.length, 4, 'four files in one request');
  assert.deepEqual(r.body.map((a) => a.content_type), ['application/octet-stream', 'image/jpeg', 'image/gif', 'image/webp']);

  // filename sanitising
  r = await upload(base, alice.token, ch, [{ name: '../../etc/pass\\wd.txt', data: Buffer.from('x') }, { name: 'n'.repeat(300) + '.txt', data: Buffer.from('y') }]);
  assert.equal(r.status, 201);
  assert.ok(r.body.every((a) => !/[\/\\]/.test(a.filename) && a.filename.length > 0 && a.filename.length <= 128), 'path separators removed, 128 chars max');
  assert.equal(r.body[0].url, `/api/attachments/${r.body[0].id}/${encodeURIComponent(r.body[0].filename)}`);

  // limits and access
  r = await upload(base, alice.token, ch, ['a', 'b', 'c', 'd', 'e'].map((n) => ({ name: n + '.txt', data: Buffer.from(n) })));
  assert.equal(r.status, 400, 'more than four files is rejected');
  r = await upload(base, alice.token, ch, [{ name: 'big.bin', data: Buffer.alloc(68 * 1024 * 1024, 7) }]);
  assert.equal(r.status, 413); assert.equal(r.body.error, 'payload_too_large');
  r = await upload(base, alice.token, ch, [{ name: 'ok.bin', data: Buffer.alloc(66 * 1024 * 1024, 7) }]);
  assert.equal(r.status, 201, 'a 66 MB file is accepted'); assert.equal(r.body[0].size, 66 * 1024 * 1024);
  assert.equal((await upload(base, carol.token, ch, [{ name: 'x.txt', data: Buffer.from('x') }])).status, 404, 'non-member has no channel access');
  assert.equal((await upload(base, undefined, ch, [{ name: 'x.txt', data: Buffer.from('x') }])).status, 401);
  assert.equal((await upload(base, alice.token, '123456789012', [{ name: 'x.txt', data: Buffer.from('x') }])).status, 404);

  // ---- sending with attachment_ids ----
  const up = async (user, channel, name, data) => (await upload(base, user.token, channel, [{ name, data }])).body[0];
  const a1 = await up(alice, ch, 'note.txt', Buffer.from('hello file')); const a2 = await up(alice, ch, 'pic2.png', PNG);
  w.bus.clear();
  r = await w.send(alice, ch, '', { attachment_ids: [a1.id, a2.id] });
  assert.equal(r.status, 201, 'attachments allow empty content'); assert.equal(r.body.content, '');
  assert.deepEqual(r.body.attachments, [a1, a2], 'decoration lists the attachments in the order given');
  const m1 = r.body;
  const live = await B.next((f) => f.t === 'MESSAGE_CREATE' && f.d.id === m1.id);
  assert.deepEqual(live.d.attachments, [a1, a2], 'dispatched messages are decorated');
  const plain = await w.msg(alice, ch, 'no files');
  assert.deepEqual(plain.attachments, [], 'every message carries attachments (empty array)');
  const listed = (await call('GET', `/api/channels/${ch}/messages`, { token: bob.token })).body;
  assert.deepEqual(listed.find((m) => m.id === m1.id).attachments, [a1, a2], 'listed messages are decorated');
  r = await call('PATCH', `/api/channels/${ch}/messages/${m1.id}`, { token: alice.token, body: { content: 'edited' } });
  assert.deepEqual(r.body.attachments, [a1, a2], 'edits keep attachments');
  assert.equal((await w.send(alice, ch, '')).body.error, 'invalid_content', 'empty without attachments is still invalid');

  const fresh = await up(alice, ch, 'f.txt', Buffer.from('f'));
  const bobs = await up(bob, ch, 'b.txt', Buffer.from('b'));
  const other = await up(alice, second.id, 'o.txt', Buffer.from('o'));
  for (const [label, ids] of [['used', [a1.id]], ['someone elses', [bobs.id]], ['other channel', [other.id]], ['unknown', ['0'.repeat(32)]], ['not an array', 'abc'], ['more than four', [fresh.id, a2.id, a1.id, bobs.id, other.id]]]) {
    r = await w.send(alice, ch, 'x', { attachment_ids: ids });
    assert.equal(r.status, 400, label); assert.equal(r.body.error, 'invalid_attachments', label);
  }
  assert.equal((await w.send(alice, ch, 'still free', { attachment_ids: [fresh.id] })).status, 201, 'a rejected send does not consume ids');

  // ---- download ----
  let res = await fetch(base + att.url);
  assert.equal(res.status, 200, 'public, no token'); assert.equal(res.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.ok(!/attachment/i.test(res.headers.get('content-disposition') || ''), 'images are inline');
  res = await fetch(base + a1.url);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream'); assert.match(res.headers.get('content-disposition'), /^attachment/i);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff'); assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(await res.text(), 'hello file');
  const liar = (await upload(base, alice.token, ch, [{ name: 'liar.png', data: Buffer.from('<script>alert(1)</script>'), type: 'image/png' }])).body[0];
  res = await fetch(base + liar.url);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream', 'sniffed non-images never served as images'); assert.match(res.headers.get('content-disposition'), /^attachment/i); await res.text();
  res = await fetch(`${base}/api/attachments/${'ab'.repeat(16)}/nothing.png`); assert.equal(res.status, 404); await res.text();

  // ---- deleting a message removes rows and files ----
  assert.equal(rows('SELECT * FROM attachments WHERE message_id = ?', m1.id).length, 2);
  assert.equal((await call('DELETE', `/api/channels/${ch}/messages/${m1.id}`, { token: alice.token })).status, 204);
  assert.equal(rows('SELECT * FROM attachments WHERE message_id = ?', m1.id).length, 0, 'attachment rows cascade with the message');
  assert.ok(await waitFor(() => !fs.existsSync(file(a1.id)) && !fs.existsSync(file(a2.id))), 'attachment files are deleted with the message');
  res = await fetch(base + a1.url); assert.equal(res.status, 404, 'gone after delete'); await res.text();

  // ---- emoji ----
  const emojiForm = (name, data, filename = 'e.png') => { const fd = new FormData(); if (name !== undefined) fd.append('name', name); if (data) fd.append('file', new Blob([data]), filename); return fd; };
  const postEmoji = async (user, guildId, fd) => { const rr = await fetch(`${base}/api/guilds/${guildId}/emojis`, { method: 'POST', headers: { authorization: 'Bearer ' + user.token }, body: fd }); const t = await rr.text(); let body = null; try { body = JSON.parse(t); } catch { body = t; } return { status: rr.status, body }; };
  r = await postEmoji(alice, g.id, emojiForm('party_blob', PNG));
  assert.equal(r.status, 201, 'owner needs no role for manage_emojis');
  const em = r.body;
  assert.deepEqual(Object.keys(em).sort(), ['guild_id', 'id', 'name', 'url']); assert.equal(em.guild_id, g.id); assert.equal(em.name, 'party_blob');
  res = await fetch(base + em.url); assert.equal(res.status, 200); assert.equal(res.headers.get('content-type'), 'image/png'); await res.arrayBuffer();
  const upd = await B.next((f) => f.t === 'GUILD_EMOJIS_UPDATE');
  assert.equal(upd.d.guild_id, g.id); assert.deepEqual(upd.d.emojis, [em], 'GUILD_EMOJIS_UPDATE carries the full list');
  assert.equal(w.seen((p) => p.t === 'GUILD_EMOJIS_UPDATE')[0].guild_id, g.id, 'dispatched to the guild');
  await A.next((f) => f.t === 'GUILD_EMOJIS_UPDATE');
  assert.equal((await postEmoji(alice, g.id, emojiForm('party_blob', GIF))).body.error, 'name_taken'); assert.equal((await postEmoji(alice, g.id, emojiForm('party_blob', GIF))).status, 409);
  for (const bad of ['a', 'x'.repeat(33), 'Bad-Name', 'has space', '']) assert.equal((await postEmoji(alice, g.id, emojiForm(bad, PNG))).body.error, 'invalid_name', 'name ' + JSON.stringify(bad));
  assert.equal((await postEmoji(alice, g.id, emojiForm('ab', GIF, 'a.gif'))).status, 201, '2 chars is enough');
  assert.equal((await postEmoji(alice, g.id, emojiForm('x'.repeat(32), WEBP, 'a.webp'))).status, 201, '32 chars is the maximum');
  assert.equal((await postEmoji(alice, g.id, emojiForm('jpeg_one', JPG, 'a.jpg'))).status, 201);
  r = await postEmoji(alice, g.id, emojiForm('not_img', Buffer.from('definitely text'), 'a.png'));
  assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_image');
  r = await postEmoji(alice, g.id, emojiForm('too_big', Buffer.concat([PNG, Buffer.alloc(300 * 1024)]), 'a.png'));
  assert.equal(r.body.error, 'invalid_image', 'over 256 KB');
  r = await postEmoji(bob, g.id, emojiForm('bobs_one', PNG)); assert.equal(r.status, 403); assert.equal(r.body.error, 'forbidden');
  r = await call('GET', `/api/guilds/${g.id}/emojis`, { token: bob.token });
  assert.equal(r.status, 200); assert.equal(r.body.length, 4); assert.deepEqual(r.body.find((e) => e.name === 'party_blob'), em);
  assert.equal((await call('GET', `/api/guilds/${g.id}/emojis`, { token: carol.token })).status, 404, 'members only');
  const s3 = await w.stream(bob);
  assert.deepEqual(s3.ready.d.guilds[0].emojis.map((e) => e.name).sort(), ['ab', 'jpeg_one', 'party_blob', 'x'.repeat(32)], 'guildExtras puts emojis in READY');
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/emojis/${em.id}`, { token: bob.token })).status, 403);
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/emojis/${em.id}`, { token: alice.token })).status, 204);
  const after = await B.next((f) => f.t === 'GUILD_EMOJIS_UPDATE' && !f.d.emojis.some((e) => e.id === em.id));
  assert.equal(after.d.emojis.length, 3);
  assert.equal((await call('GET', `/api/guilds/${g.id}/emojis`, { token: alice.token })).body.length, 3);

  // the 50 emoji limit
  for (let i = 0; i < 47; i++) assert.equal((await postEmoji(alice, g.id, emojiForm('bulk_' + String(i).padStart(2, '0'), PNG))).status, 201);
  r = await postEmoji(alice, g.id, emojiForm('one_more', PNG));
  assert.equal(r.status, 400); assert.equal(r.body.error, 'limit_reached');

  // ---- cascades through core deletes ----
  const doomed = await w.guild(carol, 'Doomed');
  const dAtt = (await upload(base, carol.token, doomed.general.id, [{ name: 'd.png', data: PNG }])).body[0];
  await w.send(carol, doomed.general.id, 'with file', { attachment_ids: [dAtt.id] });
  assert.equal((await postEmoji(carol, doomed.id, emojiForm('gone_soon', PNG))).status, 201);
  assert.equal(app.store.deleteGuild(doomed.id), true);
  assert.equal(rows('SELECT * FROM emojis WHERE guild_id = ?', doomed.id).length, 0, 'emoji rows cascade with the guild');
  assert.equal(rows('SELECT * FROM attachments WHERE channel_id = ?', doomed.general.id).length, 0, 'attachment rows cascade with the channel');
  assert.ok(sameIds(rows('SELECT id FROM emojis WHERE guild_id = ?', g.id).map((x) => x.id), (await call('GET', `/api/guilds/${g.id}/emojis`, { token: alice.token })).body.map((e) => e.id)), 'other guilds keep theirs');

  // ---- startup removes files with no row ----
  fs.mkdirSync(path.join(dir2, 'uploads'), { recursive: true });
  const orphan = path.join(dir2, 'uploads', 'f'.repeat(32));
  fs.writeFileSync(orphan, 'orphan');
  app2 = createApp({ dbFile: ':memory:', dataDir: dir2, features: ['uploads'] });
  assert.ok(await waitFor(() => !fs.existsSync(orphan)), 'orphan file removed on startup');

  console.log('uploads check passed');
} finally {
  if (w) await w.closeStreams();
  if (app2) app2.close();
  if (app) app.close();
  rmDir(dir); rmDir(dir2);
}
