import test from 'node:test';
import assert from 'node:assert/strict';
import sqlite from 'node:sqlite';
import { ftsQuery, words, likePattern, setup } from '../../../server/features/search.js';
import { highlightParts, searchPath } from '../../../client/features/search.js';
import { createApp } from '../../../server/index.js';

test('ftsQuery quotes every word and never passes syntax through', () => {
  assert.equal(ftsQuery('red apple'), '"red" "apple"');
  assert.equal(ftsQuery('a"b OR NEAR( *'), '"a""b" "OR" "NEAR("');
  assert.equal(ftsQuery('... !!'), null);
  assert.deepEqual(words('  a   b '), ['a', 'b']);
});

test('likePattern escapes wildcards', () => {
  assert.equal(likePattern('50%_\\'), '%50\\%\\_\\\\%');
});

test('highlightParts marks case-insensitive hits and keeps all text', () => {
  const p = highlightParts('The Quick fox. quick!', ['quick', 'fox']);
  assert.equal(p.map((x) => x.text).join(''), 'The Quick fox. quick!');
  assert.deepEqual(p.filter((x) => x.hit).map((x) => x.text), ['Quick', 'fox', 'quick']);
  assert.equal(highlightParts('a.b', ['.']).filter((x) => x.hit).length, 1);
  assert.deepEqual(highlightParts('plain', []), [{ text: 'plain', hit: false }]);
});

test('searchPath picks guild or channel endpoint', () => {
  assert.match(searchPath({ id: 'c', guild_id: 'g' }, 'x y'), /^\/api\/guilds\/g\/messages\/search\?q=x\+y/);
  assert.match(searchPath({ id: 'c', guild_id: 'g' }, 'x', { thisChannel: true }), /^\/api\/channels\/c\//);
  assert.match(searchPath({ id: 'd', guild_id: null }, 'x'), /^\/api\/channels\/d\//);
});

test('LIKE fallback works when FTS5 is unavailable and quirky input is safe', async () => {
  const real = sqlite.DatabaseSync.prototype.exec;
  sqlite.DatabaseSync.prototype.exec = function exec(sql) {
    if (/fts5/i.test(sql)) throw new Error('no fts5');
    return real.call(this, sql);
  };
  let app;
  try { app = createApp({ dbFile: ':memory:', features: [{ name: 'search', setup }] }); } finally { sqlite.DatabaseSync.prototype.exec = real; }
  const server = app.server;
  await new Promise((res) => server.listen(0, res));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (m, p, token, body) => {
    const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  try {
    const t = (await call('POST', '/api/auth/register', null, { username: 'dana', password: 'secretpass1' })).body.token;
    const g = (await call('POST', '/api/guilds', t, { name: 'G' })).body;
    const ch = (await call('GET', `/api/guilds/${g.id}/channels`, t)).body[0];
    await call('POST', `/api/channels/${ch.id}/messages`, t, { content: '100% sure_thing' });
    await call('POST', `/api/channels/${ch.id}/messages`, t, { content: '100 sureXthing' });
    const r = await call('GET', `/api/channels/${ch.id}/messages/search?q=${encodeURIComponent('100% sure_thing')}`, t);
    assert.equal(r.status, 200); assert.equal(r.body.total, 1);
  } finally { app.close(); }
});

test('C3: the panel resets on guild change, not on channel change', async () => {
  const { install } = await import('../../../client/features/search.js');
  const events = [];
  install({ loadStyle() {}, addIcon() {}, addHeaderAction() {}, on: (e) => events.push(e) });
  assert.ok(events.includes('guild-selected') && events.includes('logout'));
  assert.ok(!events.includes('channel-selected'));
});
