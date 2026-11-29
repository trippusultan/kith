// Acceptance check for FEATURES.md 3.4 (embeds).
// Runs a local page server; link previews of private addresses only work with config.allowPrivateNetworks (tests only).
import http from 'node:http';
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, sleep, world } from './_kit.mjs';

const dir = tmpDir('embeds'); const dir2 = tmpDir('embeds-default'); const dir3 = tmpDir('embeds-off');
const hits = {};
const page = (head, body = '<p>hi</p>') => `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;
const OG = page('<title>Fallback Title</title><meta property="og:title" content="  Hello   Parley\n World  "><meta property="og:description" content="A   page\n about   things"><meta property="og:site_name" content="Local Site">');
const html = (res, body, status = 200, extra = {}) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...extra }); res.end(body); };
const origin = http.createServer((req, res) => {
  const p = req.url.split('?')[0]; hits[p] = (hits[p] || 0) + 1;
  if (p === '/page' || p === '/cached' || p === '/priv' || p === '/off' || p === '/one' || p === '/two' || p === '/three' || p === '/four') return html(res, OG);
  if (p === '/plain') return html(res, page('<title>Just   a Title</title>'));
  if (p === '/long') return html(res, page(`<meta property="og:title" content="${'T'.repeat(300)}"><meta property="og:description" content="${'D'.repeat(600)}">`));
  if (p === '/json') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"title":"nope"}'); }
  if (p === '/r3a') return html(res, '', 302, { location: '/r3b' });
  if (p === '/r3b') return html(res, '', 302, { location: '/r3c' });
  if (p === '/r3c') return html(res, '', 302, { location: '/page' });
  if (p === '/r4a') return html(res, '', 302, { location: '/r4b' });
  if (p === '/r4b') return html(res, '', 302, { location: '/r4c' });
  if (p === '/r4c') return html(res, '', 302, { location: '/r4d' });
  if (p === '/r4d') return html(res, '', 302, { location: '/page' });
  if (p === '/bigok') return html(res, page('<title>Early Title</title>') + '<!--' + 'x'.repeat(700 * 1024) + '-->');
  if (p === '/bigbad') return html(res, page('<!--' + 'x'.repeat(600 * 1024) + '--><title>Late Title</title>'));
  if (p === '/hang') return; // never answers: the 5 s timeout must cut it off
  res.writeHead(404, { 'content-type': 'text/plain' }); res.end('nope');
});
await new Promise((r) => origin.listen(0, '127.0.0.1', r));
const O = `http://127.0.0.1:${origin.address().port}`;
let app; let w; let app2; let w2; let app3; let w3;
try {
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['embeds'], config: { embeds: { allowPrivateNetworks: true } } });
  w = await world(app);
  const alice = await w.reg('alice'); const bob = await w.reg('bob');
  const g = await w.guild(alice, 'Links', bob); const ch = g.general.id;
  const B = await w.stream(bob);
  const embedsOf = async (id) => (await w.call('GET', `/api/channels/${ch}/messages`, { token: bob.token })).body.find((m) => m.id === id).embeds;
  const upd = (id, pred = () => true, ms = 8000) => B.next((f) => f.t === 'MESSAGE_UPDATE' && f.d.id === id && pred(f.d), ms);

  // slow / negative cases are posted first so they run while the positive ones are asserted
  const hang = await w.msg(alice, ch, `stuck ${O}/hang`);
  const asJson = await w.msg(alice, ch, `data ${O}/json`);
  const redir4 = await w.msg(alice, ch, `too many hops ${O}/r4a`);
  const bigbad = await w.msg(alice, ch, `late ${O}/bigbad`);

  // ---- positive case ----
  const plainMsg = await w.msg(alice, ch, 'no links here');
  assert.deepEqual(plainMsg.embeds, [], 'embeds is always present');
  w.bus.clear();
  const first = await w.msg(alice, ch, `look at ${O}/page please`);
  assert.deepEqual(first.embeds, [], 'embeds are empty until fetched');
  const u1 = await upd(first.id, (d) => d.embeds.length === 1);
  assert.deepEqual(u1.d.embeds, [{ url: `${O}/page`, title: 'Hello Parley World', description: 'A page about things', site_name: 'Local Site' }], 'og tags parsed, whitespace collapsed, only text fields');
  assert.equal(u1.d.edited_at, null, 'an embed update is not an edit');
  const ev = w.seen((p) => p.t === 'MESSAGE_UPDATE' && p.d.id === first.id && p.d.embeds.length === 1)[0];
  assert.equal(ev.guild_id, g.id, 'MESSAGE_UPDATE goes to the guild');
  assert.deepEqual(await embedsOf(first.id), u1.d.embeds, 'listed messages carry the embeds');

  // title fallback, caps
  const plain = await w.msg(alice, ch, `${O}/plain`);
  const u2 = await upd(plain.id, (d) => d.embeds.length === 1);
  assert.equal(u2.d.embeds[0].title, 'Just a Title', '<title> is the fallback');
  assert.equal(u2.d.embeds[0].url, `${O}/plain`);
  const long = await w.msg(alice, ch, `${O}/long`);
  const u3 = await upd(long.id, (d) => d.embeds.length === 1);
  assert.ok(u3.d.embeds[0].title.length > 150 && u3.d.embeds[0].title.length <= 200, 'title capped at 200');
  assert.ok(u3.d.embeds[0].description.length > 300 && u3.d.embeds[0].description.length <= 400, 'description capped at 400');

  // at most three links are previewed
  const many = await w.msg(alice, ch, `${O}/one ${O}/two ${O}/three ${O}/four`);
  const u4 = await upd(many.id, (d) => d.embeds.length >= 3);
  await sleep(600);
  const manyEmbeds = await embedsOf(many.id);
  assert.equal(manyEmbeds.length, 3, 'only three of four links are previewed');
  assert.ok(manyEmbeds.every((e) => [`${O}/one`, `${O}/two`, `${O}/three`, `${O}/four`].includes(e.url)));
  assert.ok(u4.d.embeds.every((e) => Object.keys(e).sort().join() === 'description,site_name,title,url'), 'embed keys are exactly url, title, description, site_name');

  // redirects (3 allowed), read cap
  const r3 = await w.msg(alice, ch, `${O}/r3a`);
  assert.equal((await upd(r3.id, (d) => d.embeds.length === 1)).d.embeds[0].title, 'Hello Parley World', 'three redirects are followed');
  const big = await w.msg(alice, ch, `${O}/bigok`);
  assert.equal((await upd(big.id, (d) => d.embeds.length === 1)).d.embeds[0].title, 'Early Title', 'a large page is read up to its cap');

  // cache: the same URL is fetched once
  const c1 = await w.msg(alice, ch, `${O}/cached`);
  await upd(c1.id, (d) => d.embeds.length === 1);
  const c2 = await w.msg(bob, ch, `again ${O}/cached`);
  let cachedEmbeds = c2.embeds;
  for (let i = 0; i < 40 && cachedEmbeds.length === 0; i++) { await sleep(100); cachedEmbeds = await embedsOf(c2.id); }
  assert.equal(cachedEmbeds.length, 1, 'the second message gets the preview too');
  assert.equal(hits['/cached'], 1, 'cached by URL: one fetch for two messages');

  // edit re-previews with the new URL
  const e1 = await w.msg(alice, ch, 'first no link');
  w.bus.clear();
  const edited = await w.call('PATCH', `/api/channels/${ch}/messages/${e1.id}`, { token: alice.token, body: { content: `now ${O}/plain` } });
  assert.equal(edited.status, 200);
  const ue = await upd(e1.id, (d) => d.embeds.length === 1);
  assert.equal(ue.d.embeds[0].url, `${O}/plain`); assert.ok(ue.d.edited_at, 'the edit itself is still an edit');

  // ---- negatives, now that the control cases have finished ----
  await sleep(1500);
  assert.deepEqual(await embedsOf(asJson.id), [], 'non-HTML responses give no embed');
  assert.deepEqual(await embedsOf(redir4.id), [], 'four redirects are too many');
  assert.deepEqual(await embedsOf(bigbad.id), [], 'text beyond the 512 KB read cap is never seen');
  await sleep(4000); // the hanging page is cut at 5 s after it was posted
  assert.deepEqual(await embedsOf(hang.id), [], 'a page that never answers gives no embed');
  assert.ok(hits['/hang'] >= 1, 'the hanging page really was requested');
  await B.none((f) => f.t === 'MESSAGE_UPDATE' && [asJson.id, redir4.id, bigbad.id, hang.id].includes(f.d.id) && f.d.embeds.length > 0, 100);

  // ---- default config refuses private addresses ----
  app2 = createApp({ dbFile: ':memory:', dataDir: dir2, features: ['embeds'] });
  w2 = await world(app2);
  const a2 = await w2.reg('alice'); const g2 = await w2.guild(a2, 'Private');
  const port = origin.address().port;
  const mp = await w2.msg(a2, g2.general.id, `${O}/priv`);
  const ml = await w2.msg(a2, g2.general.id, `http://localhost:${port}/priv`);
  // ---- disabled ----
  app3 = createApp({ dbFile: ':memory:', dataDir: dir3, features: ['embeds'], config: { embeds: { enabled: false, allowPrivateNetworks: true } } });
  w3 = await world(app3);
  const a3 = await w3.reg('alice'); const g3 = await w3.guild(a3, 'Off');
  const mo = await w3.msg(a3, g3.general.id, `${O}/off`);
  await sleep(2000);
  const read = async (ww, gg, u, id) => (await ww.call('GET', `/api/channels/${gg.general.id}/messages`, { token: u.token })).body.find((m) => m.id === id).embeds;
  assert.deepEqual(mp.embeds, []);
  assert.deepEqual(await read(w2, g2, a2, mp.id), [], '127.0.0.1 is refused by default');
  assert.deepEqual(await read(w2, g2, a2, ml.id), [], 'localhost is refused by default');
  assert.equal(hits['/priv'] || 0, 0, 'the private address was never even connected to');
  assert.deepEqual(await read(w3, g3, a3, mo.id), [], 'enabled:false turns previews off');
  assert.equal(hits['/off'] || 0, 0, 'nothing fetched when disabled');

  console.log('embeds check passed');
} finally {
  if (w) await w.closeStreams();
  if (w2) await w2.closeStreams();
  if (w3) await w3.closeStreams();
  for (const a of [app, app2, app3]) if (a) a.close();
  origin.closeAllConnections(); await new Promise((r) => origin.close(r));
  rmDir(dir); rmDir(dir2); rmDir(dir3);
}
