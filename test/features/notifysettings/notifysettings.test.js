import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { parseSettings } from '../../../server/features/notifysettings.js';
import { applySetting, mutedIn, levelIn, dimRules } from '../../../client/features/notifysettings.js';

test('parseSettings validates and keeps old values on partial bodies', () => {
  assert.deepEqual(parseSettings({ kind: 'guild', muted: true, level: 'none' }), { kind: 'guild', muted: true, level: 'none' });
  assert.deepEqual(parseSettings({ kind: 'channel' }, { muted: 1, level: 'mentions' }), { kind: 'channel', muted: true, level: 'mentions' });
  assert.deepEqual(parseSettings({ kind: 'channel' }), { kind: 'channel', muted: false, level: 'all' });
  for (const bad of [null, [], 'x', {}, { kind: 'planet' }, { kind: 'guild', muted: 'yes' }, { kind: 'guild', muted: 1 }, { kind: 'guild', level: 'loud' }]) assert.equal(parseSettings(bad), null, JSON.stringify(bad));
});

test('client logic: mute inherits from the guild, level falls back channel -> guild -> all', () => {
  const m = new Map();
  const ch = { id: 'c1', guild_id: 'g1' }; const guild = { id: 'g1' }; const dm = { id: 'd1', guild_id: null };
  assert.equal(mutedIn(m, ch), false); assert.equal(levelIn(m, ch), 'all');
  applySetting(m, { target_id: 'g1', kind: 'guild', muted: true, level: 'mentions' });
  assert.equal(mutedIn(m, ch), true); assert.equal(mutedIn(m, guild), true); assert.equal(levelIn(m, ch), 'mentions');
  applySetting(m, { target_id: 'c1', kind: 'channel', muted: false, level: 'none' });
  assert.equal(levelIn(m, ch), 'none'); assert.equal(mutedIn(m, ch), true, 'guild mute still applies');
  assert.equal(mutedIn(m, dm), false);
  applySetting(m, { target_id: 'g1', kind: 'guild', muted: false, level: 'all' });
  assert.equal(m.has('g1'), false, 'defaults are dropped');
  assert.equal(mutedIn(m, ch), false); assert.equal(mutedIn(m, null), false); assert.equal(levelIn(m, undefined), 'all');
  assert.equal(dimRules(['a"b'], (s) => s.replace('"', '\\"')), '.chan-item[data-channel-id="a\\"b"] > .chan { opacity: .5; }');
});

test('notify settings over HTTP: cascade, cleanup and privacy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-ns-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['notifysettings', 'moderation'] });
  try {
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const call = async (method, p, token, body) => {
      const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const t = await res.text();
      return { status: res.status, body: t ? JSON.parse(t) : null };
    };
    const ann = (await call('POST', '/api/auth/register', null, { username: 'ann', password: 'password-ann' })).body;
    const g = (await call('POST', '/api/guilds', ann.token, { name: 'G' })).body;
    const extra = (await call('POST', `/api/guilds/${g.id}/channels`, ann.token, { name: 'two' })).body;
    const n = () => app.store.db.prepare('SELECT COUNT(*) AS n FROM notify_settings').get().n;

    const r = await call('PUT', `/api/users/@me/notify/${extra.id}`, ann.token, { kind: 'channel', muted: true });
    assert.deepEqual(r.body, { target_id: extra.id, kind: 'channel', muted: true, level: 'all' });
    await call('PUT', `/api/users/@me/notify/${g.id}`, ann.token, { kind: 'guild', level: 'mentions' });
    assert.equal(n(), 2);
    assert.equal((await call('PUT', `/api/users/@me/notify/${g.id}`, ann.token, { kind: 'channel', muted: true })).status, 404, 'kind must match the target');
    assert.equal((await call('DELETE', `/api/users/@me/notify/${extra.id}`, ann.token)).status, 204);
    assert.equal((await call('DELETE', `/api/users/@me/notify/${extra.id}`, ann.token)).status, 204, 'repeat delete is fine');
    await call('PUT', `/api/users/@me/notify/${extra.id}`, ann.token, { kind: 'channel', muted: true });
    await call('DELETE', `/api/channels/${extra.id}`, ann.token);
    assert.equal(n(), 1, 'deleting a channel removes its settings');
    await call('DELETE', `/api/guilds/${g.id}`, ann.token);
    assert.equal(n(), 0, 'deleting a guild removes its settings');
  } finally {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
