import test from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedAddress, extractUrls, parseHtml } from '../../../server/features/embeds.js';
import { cardModel, safeHref } from '../../../client/features/embeds.js';

test('IPv4 blocked ranges and edges', () => {
  for (const ip of ['0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '127.0.0.1', '127.255.255.254', '100.64.0.1', '100.127.255.255', '169.254.169.254',
    '172.16.0.1', '172.31.255.255', '192.168.1.1', '224.0.0.1', '239.255.255.255', '255.255.255.255', '240.0.0.1', '198.18.0.1']) assert.equal(isBlockedAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '100.63.255.255', '100.128.0.1', '172.15.255.255', '172.32.0.1', '169.253.0.1', '192.167.0.1', '192.169.0.1', '11.0.0.1', '223.255.255.255']) assert.equal(isBlockedAddress(ip), false, ip);
});

test('IPv6 blocked ranges and edges', () => {
  for (const ip of ['::', '::1', 'fe80::1', 'febf::1', 'fc00::1', 'fdff::1', 'ff02::1', 'fec0::1', '2001:db8::1', '2001:0:1::1', '2002:7f00:1::', '2002:0a00:0001::1', '64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '0:0:0:0:0:0:0:1']) assert.equal(isBlockedAddress(ip), true, ip);
  for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001::1', '2002:0808:0808::1', '64:ff9b::0808:0808']) assert.equal(isBlockedAddress(ip), false, ip);
});

test('IPv4-mapped IPv6 follows the IPv4 rules', () => {
  for (const ip of ['::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.1.2.3', '::ffff:192.168.0.1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '::ffff:255.255.255.255', '0:0:0:0:0:ffff:7f00:1']) assert.equal(isBlockedAddress(ip), true, ip);
  for (const ip of ['::ffff:8.8.8.8', '::ffff:808:808']) assert.equal(isBlockedAddress(ip), false, ip);
});

test('garbage and zone ids are blocked', () => {
  for (const ip of ['', 'localhost', 'example.com', '1.2.3', '1.2.3.4.5', '999.1.1.1', 'fe80::1%eth0', '::g', ':::', '1::2::3', null, undefined, 42]) assert.equal(isBlockedAddress(ip), true, String(ip));
});

test('extractUrls trims punctuation, dedupes, caps at three', () => {
  assert.deepEqual(extractUrls('see (https://a.example/x). and https://a.example/x, <http://b.example/y> ftp://no.example'), ['https://a.example/x', 'http://b.example/y']);
  assert.equal(extractUrls('http://a.b/1 http://a.b/2 http://a.b/3 http://a.b/4').length, 3);
  assert.deepEqual(extractUrls('no links'), []);
});

test('parseHtml: og tags, fallbacks, entities, caps, comments', () => {
  const p = parseHtml('<title>T &amp; U</title><meta property="og:title" content="  A &lt;b&gt;\n &#39;q&#x27; "><META NAME=\'og:description\' content=D1><meta property="og:site_name" content="Site">');
  assert.deepEqual(p, { title: "A <b> 'q'", description: 'D1', site_name: 'Site' });
  assert.deepEqual(parseHtml('<title> Only\n  title </title>'), { title: 'Only title', description: null, site_name: null });
  assert.equal(parseHtml('<!-- <title>hidden</title> --><p>x</p>'), null);
  assert.equal(parseHtml(`<meta property="og:title" content="${'x'.repeat(500)}">`).title.length, 200);
  assert.equal(parseHtml(`<meta property="og:description" content="${'y'.repeat(900)}">`).description.length, 400);
  assert.equal(parseHtml('<title>&amp;lt;</title>').title, '&lt;');
});

test('client card model refuses non-http links', () => {
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('https://a.example/p'), 'https://a.example/p');
  assert.equal(cardModel({ url: 'javascript:x', title: 't' }), null);
  assert.deepEqual(cardModel({ url: 'https://a.example/', title: null, description: 'd', site_name: 's' }), { href: 'https://a.example/', title: 'https://a.example/', description: 'd', site: 's' });
  assert.equal(cardModel({ url: 'https://a.example/' }), null);
});

// ---- S1 / S9 regressions ----
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { setup } from '../../../server/features/embeds.js';

const ms = (fn) => { const t = process.hrtime.bigint(); const r = fn(); return [Number(process.hrtime.bigint() - t) / 1e6, r]; };

test('S1: parseHtml is linear on crafted 512 KB input', () => {
  const big = (unit) => unit.repeat(Math.ceil(512 * 1024 / unit.length));
  for (const [name, html] of [
    ['<meta ', big('<meta ')], ['<title>', big('<title>')], ['<title ', big('<title ')], ['<!--', big('<!--')],
    ['nested comment', big('<!-- <meta ')], ['unclosed comment then tags', '<!--' + big('<meta a="b" ')],
    ['meta no >', '<meta ' + big('a=" ')], ['</', big('</')], ['long attr name', '<meta ' + 'a'.repeat(512 * 1024) + '>'],
  ]) {
    const [t] = ms(() => parseHtml(html));
    assert.ok(t < 100, `${name}: ${t.toFixed(1)} ms`);
  }
});

test('S1: parseHtml keeps working after the cut (title past 64 KB is ignored, early tags kept)', () => {
  assert.equal(parseHtml('<p>' + 'x'.repeat(70000) + '</p><title>late</title>'), null);
  assert.equal(parseHtml('<title>a</title><META content="d" name="Description"><title>b</title>').description, 'd');
  assert.equal(parseHtml('<title>a</title><title>b</title>').title, 'a');
});

function fakeApi(db) {
  db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY)');
  const hooks = { afterMessageCreate: [], afterMessageUpdate: [], decorateMessages: [] };
  const msgs = new Map();
  const api = { db, hooks, config: { allowPrivateNetworks: true }, helpers: { dispatchMessageUpdate() {} }, store: { getMessage: (id) => msgs.get(Number(id)) } };
  let n = 0;
  api.post = (url) => { const m = { id: ++n, content: url }; msgs.set(m.id, m); for (const h of hooks.afterMessageCreate) h({ message: m }); };
  return api;
}
const until = async (cond, what) => { for (let i = 0; i < 300; i++) { if (cond()) return; await new Promise((r) => setTimeout(r, 20)); } assert.fail(what); };

test('S9: at most 8 fetches in flight, queue capped at 200, overflow dropped', async () => {
  let cur = 0, peak = 0, served = 0, release = false; const held = [];
  const srv = http.createServer((req, res) => {
    cur++; peak = Math.max(peak, cur);
    const done = () => { cur--; served++; res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>t</title>'); };
    if (release) done(); else held.push(done);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const o = `http://127.0.0.1:${srv.address().port}`;
  const db = new DatabaseSync(':memory:');
  const api = fakeApi(db); setup(api);
  try {
    for (let i = 0; i < 215; i++) api.post(`${o}/p${i}`);
    await until(() => held.length === 8, 'eight requests reach the server');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(held.length, 8); assert.equal(peak, 8);
    release = true; held.splice(0).forEach((f) => f());
    await until(() => served === 208, 'the 8 + 200 queued fetches complete');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(served, 208, 'overflow beyond 200 queued was dropped'); assert.equal(peak, 8);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('S9: embed cache keeps at most 10,000 rows, oldest evicted', async () => {
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>t</title>'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const o = `http://127.0.0.1:${srv.address().port}`;
  const db = new DatabaseSync(':memory:');
  const api = fakeApi(db); setup(api);
  try {
    db.exec('BEGIN');
    const ins = db.prepare('INSERT INTO embed_cache (url, embed, expires_at) VALUES (?, NULL, ?)');
    for (let i = 0; i < 10000; i++) ins.run(`old${i}`, Date.now() + 1e9);
    db.exec('COMMIT');
    api.post(`${o}/new1`); api.post(`${o}/new2`);
    await until(() => db.prepare('SELECT 1 FROM embed_cache WHERE url = ?').get(`${o}/new2`) && db.prepare('SELECT 1 FROM embed_cache WHERE url = ?').get(`${o}/new1`), 'both cached');
    assert.equal(db.prepare('SELECT count(*) AS c FROM embed_cache').get().c, 10000);
    assert.equal(db.prepare("SELECT count(*) AS c FROM embed_cache WHERE url IN ('old0','old1')").get().c, 0, 'oldest evicted');
    assert.ok(db.prepare("SELECT 1 FROM embed_cache WHERE url = 'old9999'").get());
  } finally { srv.closeAllConnections(); srv.close(); }
});
