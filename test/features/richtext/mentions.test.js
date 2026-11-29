import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { findMentions } from '../../../server/features/mentions.js';

const names = (...n) => new Map(n.map((x, i) => [x.toLowerCase(), 'u' + i]));

test('findMentions: boundaries, longest wins, once each', () => {
  const m = names('bob', 'bobby', 'ann.lee', 'Zoe_Q');
  assert.deepEqual(findMentions('@bobby and @bob', m), ['u1', 'u0']);
  assert.deepEqual(findMentions('@bob_x', m), []);
  assert.deepEqual(findMentions('a@bob', m), []);
  assert.deepEqual(findMentions('_@bob', m), []);
  assert.deepEqual(findMentions('(@zoe_q)', m), ['u3']);
  assert.deepEqual(findMentions('@ann.lee. @ann.lee', m), ['u2']);
  assert.deepEqual(findMentions('@bobé', m), []);
  assert.deepEqual(findMentions('@@bob', m), ['u0']);
  assert.deepEqual(findMentions('@', m), []);
  assert.deepEqual(findMentions(null, m), []);
  assert.deepEqual(findMentions('@bob', new Map()), []);
});

test('findMentions: long input is fast', () => {
  const t0 = performance.now();
  findMentions('@'.repeat(500000) + '@bob', names('bob'));
  findMentions('@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'.repeat(20000), names('bob'));
  assert.ok(performance.now() - t0 < 2000);
});

test('decoration over HTTP, including a DM-less guild and a missing dms table', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-rt-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['mentions'] });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, token, body) => {
    const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  try {
    const a = (await call('POST', '/api/auth/register', null, { username: 'alice', password: 'password-alice' })).body;
    const b = (await call('POST', '/api/auth/register', null, { username: 'bob', password: 'password-bob' })).body;
    const g = (await call('POST', '/api/guilds', a.token, { name: 'G' })).body;
    const ch = (await call('GET', `/api/guilds/${g.id}/channels`, a.token)).body[0];
    const inv = (await call('POST', `/api/guilds/${g.id}/invites`, a.token)).body;
    await call('POST', `/api/invites/${inv.code}`, b.token);
    const sent = await call('POST', `/api/channels/${ch.id}/messages`, a.token, { content: 'hi @Bob, @alice' });
    assert.equal(sent.status, 201);
    assert.deepEqual(sent.body.mentions.sort(), [a.user.id, b.user.id].sort());
    const list = await call('GET', `/api/channels/${ch.id}/messages`, b.token);
    assert.ok(list.body.every((m) => Array.isArray(m.mentions)));
  } finally {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B1/C8: self mention chip avoids the shell `.me` class; notification key is per user', async () => {
  const { mentionClass, storeKey } = await import('../../../client/features/richtext.js');
  assert.ok(!mentionClass(true).split(' ').includes('me'));
  assert.match(mentionClass(true), /rt-mention/);
  assert.notEqual(storeKey('1'), storeKey('2'));
  assert.notEqual(storeKey('1'), 'parley.notifications');
});
