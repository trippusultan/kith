import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { listen, sse } from '../../../verify/lib.mjs';

test('voice ops over real HTTP: join, rejection rules and channel deletion cleanup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-voice-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['voice'] });
  const base = await listen(app.server);
  const seen = []; app.bus.on('dispatch', (e) => seen.push(e));
  const j = async (method, url, body, token) => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text(); return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  try {
    const reg = async (u) => { const r = await j('POST', '/api/auth/register', { username: u, password: 'password-' + u }); return { token: r.body.token, id: r.body.user.id }; };
    const a = await reg('ann'); const b = await reg('ben');
    const g = (await j('POST', '/api/guilds', { name: 'G' }, a.token)).body;
    const v = (await j('POST', `/api/guilds/${g.id}/channels`, { name: 'v', type: 'voice' }, a.token)).body;
    const op = (u, n, d) => j('POST', '/gateway/ops', { op: n, d }, u.token);
    const sa = await sse(base + '/gateway?token=' + encodeURIComponent(a.token));
    assert.equal((await op(a, 4, { channel_id: v.id })).status, 204);
    assert.equal(seen.at(-1).d.muted, false);
    assert.equal((await op(b, 4, { channel_id: v.id })).body.error, 'invalid_channel', 'non-member');
    assert.equal((await op(a, 5, { to_user_id: b.id, channel_id: v.id, signal: { type: 'bogus' } })).body.error, 'invalid_signal');
    app.bus.emit('dispatch', { t: 'CHANNEL_DELETE', d: { id: v.id, guild_id: g.id }, guild_id: g.id });
    assert.equal(seen.filter((e) => e.t === 'VOICE_STATE_UPDATE').at(-1).d.channel_id, null, 'deleting the channel ends the session');
    assert.equal((await op(a, 4, { channel_id: null })).status, 204, 'leaving when not in voice is fine');
    await sa.close();
  } finally { app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('S5: op 4 needs an open gateway stream (400 not_connected), and no state is left behind', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-voice-s5-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['voice'] });
  const base = await listen(app.server);
  const seen = []; app.bus.on('dispatch', (e) => seen.push(e));
  const j = async (method, url, body, token) => {
    const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text(); return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  try {
    const r = await j('POST', '/api/auth/register', { username: 'cy', password: 'password-cy' });
    const tok = r.body.token;
    const g = (await j('POST', '/api/guilds', { name: 'G' }, tok)).body;
    const v = (await j('POST', `/api/guilds/${g.id}/channels`, { name: 'v', type: 'voice' }, tok)).body;
    const join = () => j('POST', '/gateway/ops', { op: 4, d: { channel_id: v.id } }, tok);
    const before = seen.filter((e) => e.t === 'VOICE_STATE_UPDATE').length;
    const res = await join();
    assert.deepEqual([res.status, res.body.error], [400, 'not_connected']);
    assert.equal(seen.filter((e) => e.t === 'VOICE_STATE_UPDATE').length, before, 'no voice state was published');
    const s = await sse(base + '/gateway?token=' + encodeURIComponent(tok));
    assert.equal((await join()).status, 204, 'with an open stream it works');
    await s.close();
  } finally { app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
