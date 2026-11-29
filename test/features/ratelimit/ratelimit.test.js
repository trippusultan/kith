import test from 'node:test';
import assert from 'node:assert/strict';
import { createLimiter } from '../../../server/features/ratelimit.js';
import { countdownText } from '../../../client/features/ratelimit.js';

test('bucket allows count, then reports wait, then refills', () => {
  let t = 0;
  const l = createLimiter({}, () => t);
  const e = [['k', [5, 5]]];
  for (let i = 0; i < 5; i++) assert.equal(l.take(e), 0);
  const wait = l.take(e);
  assert.ok(wait > 0 && wait <= 1);
  t += 1000;
  assert.equal(l.take(e), 0);
});

test('a rejection consumes nothing; idle buckets are pruned', () => {
  let t = 0;
  const l = createLimiter({}, () => t);
  l.take([['a', [1, 10]], ['d', [100, 60]]]);
  assert.ok(l.take([['a', [1, 10]], ['d', [100, 60]]]) > 0);
  t += 10_000;
  l.prune();
  assert.equal(l.size(), 0);
});

test('countdown text', () => {
  assert.equal(countdownText(0), '');
  assert.match(countdownText(2.2), /3 seconds/);
  assert.match(countdownText(1), /1 second\./);
});

import { keepsCountdown } from '../../../client/features/ratelimit.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';

test('C7: the countdown survives a re-select of its own channel only', () => {
  assert.equal(keepsCountdown('a', 'a'), true);
  assert.equal(keepsCountdown('b', 'a'), false);
  assert.equal(keepsCountdown('b', null), true);
});

test('S4: public GETs do not drain the per-IP default bucket shared with login', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-rl-'));
  const app = createApp({ dbFile: ':memory:', dataDir, features: ['uploads', 'ratelimit'], config: { ratelimit: { limits: { default: [5, 60] } } } });
  await new Promise((r) => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    for (let i = 0; i < 20; i++) {
      const r = await fetch(`${base}/api/attachments/${'0'.repeat(32)}/x.png`);
      assert.equal(r.status, 404, 'request ' + i); await r.arrayBuffer();
    }
    const reg = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'ann', password: 'password-ann' }) });
    assert.equal(reg.status, 201);
  } finally { app.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});
