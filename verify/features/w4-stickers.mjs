// Acceptance check for FEATURES.md 3.16.6 (stickers).
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sleep, PNG, GIF, WEBP, JPG } from './_kit.mjs';

const dir = tmpDir('w4-stickers');
let app; let w; let app2;
const MEDIA = /^\/api\/sticker-media\/[0-9a-f]{32}$/;
const KIB = 1024;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'stickers'] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Sticker Shop', bob, carol);
  const g2 = await w.guild(carol, 'Carols Corner', alice); // alice belongs to both guilds; bob only to g
  const g3 = await w.guild(eve, 'Foreign'); // none of the others belong here
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const mod = (await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name: 'Artists', permissions: ['manage_emojis'] } })).body;
  assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${bob.id}/roles/${mod.id}`, { token: alice.token })).status, 204);
  const A = await w.stream(alice); const C = await w.stream(carol); const E = await w.stream(eve);
  const pad = (n) => Buffer.concat([PNG, Buffer.alloc(n - PNG.length, 7)]);
  const res = async (r) => { const text = await r.text(); let body = null; try { body = text ? JSON.parse(text) : null; } catch { body = text; } return { status: r.status, body }; };
  const upload = async (token, { name = 'wave', tags = 'hello,hi', data = PNG, type = 'image/png', filename = 'w.png', gid = g.id, noFile = false, noName = false, noTags = false } = {}) => {
    const fd = new FormData();
    if (!noName) fd.append('name', name);
    if (!noTags) fd.append('tags', tags);
    if (!noFile) fd.append('file', new Blob([data], { type }), filename);
    return res(await fetch(`${w.base}/api/guilds/${gid}/stickers`, { method: 'POST', headers: token ? { authorization: 'Bearer ' + token } : {}, body: fd }));
  };
  const listStickers = async (u, gid = g.id) => call('GET', `/api/guilds/${gid}/stickers`, { token: u.token });

  // ---- upload: permissions and validation ----
  assert.equal((await upload(carol.token)).status, 403, 'needs manage_emojis');
  assert.equal((await upload(eve.token)).status, 404, 'outsiders get 404');
  assert.equal((await upload(null)).status, 401);
  let r = await upload(bob.token, { name: 'a' }); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_name', 'name under 2');
  assert.equal((await upload(bob.token, { name: ' a ' })).body.error, 'invalid_name', 'length is measured after trim');
  assert.equal((await upload(bob.token, { name: 'n'.repeat(31) })).body.error, 'invalid_name', 'name over 30');
  assert.equal((await upload(bob.token, { noName: true })).body.error, 'invalid_name', 'name is required');
  r = await upload(bob.token, { tags: 't'.repeat(51) }); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_tags', 'tags over 50');
  r = await upload(bob.token, { data: Buffer.from('MZ this is an executable, not an image'), filename: 'x.png' }); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_image', 'bytes are sniffed, not trusted');
  assert.equal((await upload(bob.token, { noFile: true })).body.error, 'invalid_image', 'a file is required');
  r = await upload(bob.token, { data: pad(512 * KIB + 1) }); assert.equal(r.status, 413); assert.equal(r.body.error, 'payload_too_large', 'over 512 KiB');
  assert.equal(count('SELECT COUNT(*) AS n FROM stickers WHERE guild_id = ?', g.id), 0, 'rejected uploads leave no rows');

  // ---- upload: success, shape, event ----
  w.bus.clear();
  r = await upload(bob.token, { name: ' wave ', tags: 'hello,hi' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body).sort(), ['format', 'guild_id', 'id', 'name', 'tags', 'url']);
  assert.equal(r.body.name, 'wave', 'name is trimmed'); assert.equal(r.body.tags, 'hello,hi'); assert.equal(r.body.guild_id, g.id); assert.equal(r.body.format, 'png'); assert.match(r.body.url, MEDIA);
  const s1 = r.body;
  const ev = w.seen((p) => p.t === 'GUILD_STICKERS_UPDATE')[0];
  assert.ok(ev && ev.guild_id === g.id && ev.d.guild_id === g.id && ev.d.stickers.length === 1 && ev.d.stickers[0].id === s1.id, 'GUILD_STICKERS_UPDATE { guild_id, stickers } to the guild');
  await C.next((f) => f.t === 'GUILD_STICKERS_UPDATE' && f.d.stickers.length === 1); await E.none((f) => f.t === 'GUILD_STICKERS_UPDATE', 300);
  assert.equal((await upload(bob.token, { name: 'max-length-name-30-chars-abcdefgh'.slice(0, 30), tags: 'x'.repeat(50), data: pad(512 * KIB), filename: 'big.png' })).status, 201, 'limits are inclusive (30 chars, 50 chars, exactly 512 KiB)');
  assert.equal((await upload(bob.token, { name: 'no-tags', noTags: true })).status, 201, 'tags are optional');
  const gifS = (await upload(alice.token, { name: 'spin', data: GIF, type: 'image/gif', filename: 's.gif' })).body;
  const webpS = (await upload(alice.token, { name: 'lazy', data: WEBP, type: 'image/webp', filename: 's.webp' })).body;
  const jpgS = (await upload(alice.token, { name: 'photo', data: JPG, type: 'image/jpeg', filename: 's.jpg' })).body;
  assert.deepEqual([gifS.format, webpS.format, jpgS.format], ['gif', 'webp', 'jpeg'], 'format comes from the sniffed bytes');
  assert.equal((await upload(alice.token, { name: 'liar', data: GIF, type: 'image/png', filename: 'liar.png' })).body.format, 'gif', 'the client claim is ignored');

  // ---- media ----
  let m = await fetch(w.base + s1.url);
  assert.equal(m.status, 200, 'public, no token'); assert.equal(m.headers.get('content-type'), 'image/png'); assert.deepEqual(Buffer.from(await m.arrayBuffer()), PNG, 'bytes round trip');
  assert.equal(m.headers.get('x-content-type-options'), 'nosniff'); assert.equal(m.headers.get('content-security-policy'), "default-src 'none'; sandbox"); assert.equal(m.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal((await fetch(w.base + gifS.url)).headers.get('content-type'), 'image/gif'); assert.equal((await fetch(w.base + jpgS.url)).headers.get('content-type'), 'image/jpeg'); assert.equal((await fetch(w.base + webpS.url)).headers.get('content-type'), 'image/webp');
  assert.equal((await fetch(w.base + '/api/sticker-media/' + 'a'.repeat(32))).status, 404, 'unknown id'); assert.equal((await fetch(w.base + '/api/sticker-media/not-hex')).status, 404);
  assert.equal(fs.readdirSync(path.join(dir, 'stickers')).length, count('SELECT COUNT(*) AS n FROM stickers'), 'files live in <dataDir>/stickers');

  // ---- list, extras ----
  r = await listStickers(carol); assert.equal(r.status, 200); assert.equal(r.body.length, 7); assert.ok(r.body.every((s) => s.guild_id === g.id && MEDIA.test(s.url) && s.id && s.name));
  assert.equal((await listStickers(eve)).status, 404, 'members only');
  assert.deepEqual((await listStickers(carol, g2.id)).body, [], 'other guilds have their own');
  const rd = (await w.stream(carol)).ready.d.guilds.find((x) => x.id === g.id);
  assert.equal(rd.stickers.length, 7, 'guildExtras: stickers'); assert.ok(rd.stickers.some((s) => s.id === s1.id && s.url === s1.url));

  // ---- patch ----
  const patch = (u, id, body, gid = g.id) => call('PATCH', `/api/guilds/${gid}/stickers/${id}`, { token: u.token, body });
  assert.equal((await patch(carol, s1.id, { name: 'hijack' })).status, 403); assert.equal((await patch(eve, s1.id, { name: 'hijack' })).status, 404);
  assert.equal((await patch(bob, '99999999', { name: 'hijack' })).status, 404, 'unknown sticker'); assert.equal((await patch(carol, s1.id, { name: 'ok-name' }, g2.id)).status, 404, 'a sticker of another guild is not found here');
  assert.equal((await patch(bob, s1.id, { name: 'x' })).body.error, 'invalid_name'); assert.equal((await patch(bob, s1.id, { tags: 't'.repeat(51) })).body.error, 'invalid_tags');
  w.bus.clear();
  r = await patch(bob, s1.id, { name: 'wave2', tags: 'greeting' });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual({ ...r.body }, { ...s1, name: 'wave2', tags: 'greeting' }, 'PATCH returns the sticker');
  assert.ok(w.seen((p) => p.t === 'GUILD_STICKERS_UPDATE' && p.d.stickers.find((s) => s.id === s1.id)?.name === 'wave2').length === 1, 'patch dispatches the whole list');
  assert.equal((await patch(bob, s1.id, { name: 'wave3' })).body.tags, 'greeting', 'PATCH is partial: omitted keys keep their value');

  // ---- messages with stickers ----
  const stk = (u, ids, extra = {}) => w.send(u, g.general.id, extra.content ?? '', { sticker_ids: ids });
  const plain = await w.msg(alice, g.general.id, 'no stickers here'); assert.deepEqual(plain.stickers, [], 'stickers is an empty array when none');
  w.bus.clear();
  r = await stk(carol, [s1.id]);
  assert.equal(r.status, 201, 'a sticker lets the content be empty: ' + JSON.stringify(r.body)); assert.equal(r.body.content, '');
  assert.deepEqual(r.body.stickers, [{ id: s1.id, name: 'wave3', url: s1.url, format: 'png' }], 'decoration shape');
  const mc = w.seen((p) => p.t === 'MESSAGE_CREATE' && p.d.id === r.body.id)[0];
  assert.deepEqual(mc && mc.d.stickers.map((s) => s.id), [s1.id], 'the dispatched message is decorated');
  await A.next((f) => f.t === 'MESSAGE_CREATE' && f.d.stickers && f.d.stickers.length === 1);
  const msgId = r.body.id;
  r = await stk(carol, [gifS.id, s1.id, jpgS.id], { content: 'with text' });
  assert.equal(r.status, 201); assert.equal(r.body.content, 'with text'); assert.deepEqual(r.body.stickers.map((s) => s.id), [gifS.id, s1.id, jpgS.id], 'order is kept (position)');
  assert.deepEqual((await call('GET', `/api/channels/${g.general.id}/messages?limit=1`, { token: alice.token })).body[0].stickers.map((s) => s.id), [gifS.id, s1.id, jpgS.id], 'listing is decorated');
  assert.equal(count('SELECT COUNT(*) AS n FROM message_stickers WHERE message_id = ?', r.body.id), 3);
  for (const [label, ids] of [['four stickers', [s1.id, gifS.id, webpS.id, jpgS.id]], ['no stickers listed', []], ['unknown id', ['99999999']], ['not a list', s1.id], ['a number', [5]]]) {
    r = await stk(carol, ids); assert.equal(r.status, 400, label); assert.equal(r.body.error, 'invalid_stickers', label);
  }
  r = await stk(carol, [s1.id, 'zzz']); assert.equal(r.body.error, 'invalid_stickers', 'one bad id spoils the list');
  assert.equal((await w.send(carol, g.general.id, '')).body.error, 'invalid_content', 'empty text without stickers is still refused');
  // stickers of any guild the author belongs to are usable everywhere
  const cs = (await upload(carol.token, { name: 'carols', gid: g2.id })).body;
  assert.equal((await upload(carol.token, { name: 'carols2', gid: g2.id })).status, 201, 'carol owns g2 and may upload (owner has manage_emojis)');
  r = await stk(alice, [cs.id]); assert.equal(r.status, 201, 'a sticker from another guild the author belongs to'); assert.equal(r.body.stickers[0].id, cs.id);
  r = await stk(bob, [cs.id]); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_stickers', 'but not from a guild the author is outside of');
  const fs3 = (await upload(eve.token, { name: 'foreign', gid: g3.id })).body;
  assert.equal((await stk(alice, [fs3.id])).body.error, 'invalid_stickers', 'nor from a guild the author never joined');

  // ---- delete ----
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/stickers/${s1.id}`, { token: carol.token })).status, 403);
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/stickers/${s1.id}`, { token: eve.token })).status, 404);
  w.bus.clear();
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/stickers/${s1.id}`, { token: bob.token })).status, 204);
  assert.ok(w.seen((p) => p.t === 'GUILD_STICKERS_UPDATE' && !p.d.stickers.some((s) => s.id === s1.id) && p.d.stickers.length === 6).length === 1, 'delete dispatches the new list');
  assert.equal((await fetch(w.base + s1.url)).status, 404, 'the media is gone'); assert.equal(count('SELECT COUNT(*) AS n FROM stickers WHERE id = ?', s1.id), 0);
  assert.equal(fs.readdirSync(path.join(dir, 'stickers')).length, count('SELECT COUNT(*) AS n FROM stickers'), 'and so is the file');
  assert.equal((await call('DELETE', `/api/guilds/${g.id}/stickers/${s1.id}`, { token: bob.token })).status, 404, 'deleting twice');
  const reread = (await call('GET', `/api/channels/${g.general.id}/messages?limit=50`, { token: alice.token })).body.find((x) => x.id === msgId);
  assert.deepEqual(reread.stickers, [], 'messages drop stickers that no longer exist');
  assert.equal(count('SELECT COUNT(*) AS n FROM message_stickers WHERE sticker_id = ?', s1.id), 0, 'message_stickers cascades');

  // ---- limit of 30 per guild ----
  let n = (await listStickers(bob)).body.length;
  for (; n < 30; n++) assert.equal((await upload(bob.token, { name: 'bulk' + n })).status, 201, 'sticker ' + (n + 1));
  r = await upload(bob.token, { name: 'bulk-over' }); assert.equal(r.status, 400); assert.equal(r.body.error, 'limit_reached', 'at most 30 per guild');
  assert.equal((await upload(carol.token, { name: 'other-guild', gid: g2.id })).status, 201, 'the limit is per guild');
  await call('DELETE', `/api/guilds/${g.id}/stickers/${gifS.id}`, { token: alice.token });
  assert.equal((await upload(bob.token, { name: 'fits-now' })).status, 201, 'deleting frees a slot');

  // ---- cascade, then orphan sweep at startup ----
  assert.equal(count('SELECT COUNT(*) AS n FROM message_stickers') > 0, true);
  assert.equal(app.store.deleteGuild(g.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM stickers WHERE guild_id = ?', g.id), 0, 'deleting the guild removes its stickers');
  assert.equal(count('SELECT COUNT(*) AS n FROM message_stickers'), 0, 'and the message links');
  await w.closeStreams(); app.close(); app = null;
  fs.writeFileSync(path.join(dir, 'stickers', 'f'.repeat(32)), 'stray');
  app2 = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'stickers'] });
  await sleep(500);
  assert.deepEqual(fs.existsSync(path.join(dir, 'stickers')) ? fs.readdirSync(path.join(dir, 'stickers')) : [], [], 'files without a row are removed at startup');

  console.log('w4-stickers check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  if (app2) app2.close();
  rmDir(dir);
}
