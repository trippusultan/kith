import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { sniffSound, cleanName, cleanVolume } from '../../../server/features/soundboard.js';
import { safeSoundUrl, hearsChannel, gain, parseLocal } from '../../../client/features/soundboard.js';

const pad = (head) => Buffer.concat([head, Buffer.alloc(64, 0)]);

test('sniffSound recognises mp3, ogg and wav by bytes', () => {
  assert.equal(sniffSound(pad(Buffer.from('ID3'))), 'audio/mpeg');
  assert.equal(sniffSound(pad(Buffer.from([0xff, 0xfb, 0x90]))), 'audio/mpeg');
  assert.equal(sniffSound(pad(Buffer.from([0xff, 0xe0, 0x00]))), null, 'reserved layer');
  assert.equal(sniffSound(pad(Buffer.from('OggS'))), 'audio/ogg');
  assert.equal(sniffSound(pad(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')]))), 'audio/wav');
  assert.equal(sniffSound(pad(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('AVI ')]))), null);
  assert.equal(sniffSound(Buffer.from('ab')), null);
});

test('cleanName and cleanVolume', () => {
  assert.equal(cleanName('  hi '), 'hi');
  assert.equal(cleanName('a'), null);
  assert.equal(cleanName('x'.repeat(33)), null);
  assert.equal(cleanName(5), null);
  assert.equal(cleanVolume('0.5'), 0.5);
  assert.equal(cleanVolume(0), 0);
  assert.equal(cleanVolume(1.01), null);
  assert.equal(cleanVolume('loud'), null);
  assert.equal(cleanVolume(''), null);
});

test('client helpers', () => {
  assert.equal(safeSoundUrl('/api/sound-media/' + 'a'.repeat(32)), '/api/sound-media/' + 'a'.repeat(32));
  assert.equal(safeSoundUrl('https://evil.example/x'), null);
  assert.equal(safeSoundUrl('/api/sound-media/../x'), null);
  assert.equal(hearsChannel({ channel_id: '5', deafened: false }, 5), true);
  assert.equal(hearsChannel({ channel_id: '5', deafened: true }, 5), false);
  assert.equal(hearsChannel(null, 5), false);
  assert.equal(hearsChannel({ channel_id: '6' }, 5), false);
  assert.equal(gain({ volume: 0.5 }, 0.5), 0.25);
  assert.equal(gain({}, 2), 1);
  assert.equal(parseLocal('0.3'), 0.3);
  assert.equal(parseLocal('9'), 1);
  assert.equal(parseLocal(null), 1);
});

test('server: upload, play with synthetic voice state, cooldown, cascade', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-'));
  let bus;
  const sim = { name: 'sb-sim', setup(api) { bus = api.bus; } };
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'soundboard', sim] });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, token, body) => {
    const res = await fetch(base + p, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    const t = await res.text();
    return { status: res.status, body: t ? JSON.parse(t) : null };
  };
  try {
    const reg = async (n) => { const r = await call('POST', '/api/auth/register', null, { username: n, password: 'password-' + n }); return { token: r.body.token, id: r.body.user.id }; };
    const a = await reg('alice'); const b = await reg('bob');
    const g = (await call('POST', '/api/guilds', a.token, { name: 'S' })).body;
    const inv = (await call('POST', `/api/guilds/${g.id}/invites`, a.token)).body;
    await call('POST', `/api/invites/${inv.code}`, b.token);
    const vc = (await call('POST', `/api/guilds/${g.id}/channels`, a.token, { name: 'v', type: 'voice' })).body;
    const up = async (token, file) => {
      const fd = new FormData(); fd.append('name', 'boing'); fd.append('file', new Blob([file]), 'x.bin');
      const res = await fetch(`${base}/api/guilds/${g.id}/sounds`, { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: fd });
      return { status: res.status, body: await res.json() };
    };
    assert.equal((await up(b.token, pad(Buffer.from('ID3')))).status, 403);
    assert.equal((await up(a.token, Buffer.from('nope nope'))).body.error, 'invalid_sound');
    const s = await up(a.token, pad(Buffer.from('OggS')));
    assert.equal(s.status, 201);
    assert.equal((await fetch(base + s.body.url)).headers.get('content-type'), 'audio/ogg');
    const play = () => call('POST', `/api/channels/${vc.id}/soundboard`, b.token, { sound_id: s.body.id });
    assert.equal((await play()).body.error, 'not_in_voice');
    bus.emit('voice-state', { guild_id: g.id, channel_id: vc.id, user_id: b.id, deafened: false, suppress: false });
    assert.equal((await play()).status, 204);
    const again = await play();
    assert.equal(again.status, 429);
    assert.equal(again.body.error, 'rate_limited');
    bus.emit('voice-state', { guild_id: g.id, channel_id: vc.id, user_id: b.id, deafened: true });
    assert.equal((await play()).body.error, 'not_in_voice');
    assert.equal(app.store.deleteGuild(g.id), true);
    assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM sounds').get().n, 0);
  } finally {
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
