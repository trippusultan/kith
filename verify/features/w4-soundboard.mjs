// Acceptance check for FEATURES.md 3.16.7 (soundboard).
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world, sameIds, sleep, PNG } from './_kit.mjs';

const dir = tmpDir('w4-soundboard');
let app; let w; let simBus = null;
const MEDIA = /^\/api\/sound-media\/[0-9a-f]{32}$/;

// minimal byte headers, padded with zeros
const pad = (head, n = 64) => Buffer.concat([head, Buffer.alloc(Math.max(0, n - head.length), 0)]);
const MP3_ID3 = pad(Buffer.concat([Buffer.from('ID3'), Buffer.from([3, 0, 0, 0, 0, 0, 0])]));
const MP3_SYNC = pad(Buffer.from([0xff, 0xfb, 0x90, 0x00]));
const OGG = pad(Buffer.concat([Buffer.from('OggS'), Buffer.from([0, 2])]));
const WAV = pad(Buffer.concat([Buffer.from('RIFF'), Buffer.from([36, 0, 0, 0]), Buffer.from('WAVE'), Buffer.from('fmt ')]));
const AVI = pad(Buffer.concat([Buffer.from('RIFF'), Buffer.from([36, 0, 0, 0]), Buffer.from('AVI '), Buffer.from('LIST')]));
const KIB512 = 512 * 1024;
const wavOf = (n) => Buffer.concat([WAV, Buffer.alloc(n - WAV.length, 5)]);

try {
  // The inline module stands in for the voice feature's bus events and makes sure the stage type exists.
  const sim = { name: 'voice-sim', setup(api) { simBus = api.bus; api.hooks.channelTypes.stage ??= { text: false }; } };
  app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', 'voice', 'soundboard', sim] });
  w = await world(app);
  const { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob'); const carol = await w.reg('carol'); const dave = await w.reg('dave');
  const erin = await w.reg('erin'); const frank = await w.reg('frank'); const gus = await w.reg('gus'); const hank = await w.reg('hank'); const eve = await w.reg('eve');
  const g = await w.guild(alice, 'Studio', bob, carol, dave, erin, frank, gus, hank);
  const g2 = await w.guild(alice, 'Other');
  const text = g.general;
  const vc = await w.channel(alice, g.id, 'booth', 'voice');
  const vc2 = await w.channel(alice, g.id, 'booth-two', 'voice');
  const stage = await w.channel(alice, g.id, 'main-stage', 'stage');
  const vcOther = await w.channel(alice, g2.id, 'elsewhere', 'voice');
  const count = (sql, ...p) => app.store.db.prepare(sql).get(...p).n;
  const A = await w.stream(alice); const B = await w.stream(bob); const E = await w.stream(eve); const H = await w.stream(hank);

  const mgr = (await call('POST', `/api/guilds/${g.id}/roles`, { token: alice.token, body: { name: 'DJ', permissions: ['manage_emojis'] } })).body;
  assert.equal((await call('PUT', `/api/guilds/${g.id}/members/${frank.id}/roles/${mgr.id}`, { token: alice.token })).status, 204);

  const mp = async (method, path, token, fields, file) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields || {})) fd.append(k, String(v));
    if (file) fd.append('file', new Blob([file.data], { type: file.type || 'application/octet-stream' }), file.name || 'sound.bin');
    const res = await fetch(w.base + path, { method, headers: token ? { authorization: 'Bearer ' + token } : {}, body: fd });
    const t = await res.text(); let body = null; try { body = t ? JSON.parse(t) : null; } catch { body = t; }
    return { status: res.status, body, headers: res.headers };
  };
  const create = (u, fields, file, gid = g.id) => mp('POST', `/api/guilds/${gid}/sounds`, u && u.token, fields, file);
  const MP3 = { data: MP3_ID3, name: 'a.mp3', type: 'audio/mpeg' };
  const play = (u, cid, sound_id) => call('POST', `/api/channels/${cid}/soundboard`, { token: u.token, body: { sound_id } });
  const list = async (u, gid = g.id) => (await call('GET', `/api/guilds/${gid}/sounds`, { token: u.token })).body;
  const state = (u, channel, extra = {}) => simBus.emit('voice-state', {
    guild_id: channel ? channel.guild_id : g.id, channel_id: channel ? channel.id : null, user_id: u.id,
    muted: false, deafened: false, video: false, streaming: false, suppress: false, request_to_speak_at: null, ...extra,
  });

  // ---- READY defaults ----
  assert.deepEqual(A.ready.d.guilds.find((x) => x.id === g.id).sounds, [], 'guildExtras carry an empty sounds list');

  // ---- upload: permissions ----
  assert.equal((await create(bob, { name: 'boing' }, MP3)).status, 403, 'plain members cannot upload');
  assert.equal((await create(eve, { name: 'boing' }, MP3)).status, 404, 'outsiders get 404');
  assert.equal((await create(null, { name: 'boing' }, MP3)).status, 401, 'needs auth');

  // ---- upload: validation ----
  let r = await create(alice, { name: 'a' }, MP3); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_name', 'name under 2');
  r = await create(alice, { name: 'n'.repeat(33) }, MP3); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_name', 'name over 32');
  r = await create(alice, {}, MP3); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_name', 'name is required');
  assert.equal((await create(alice, { name: 'bad-emoji', emoji: 'abc' }, MP3)).status, 400, 'emoji must be one emoji');
  assert.equal((await create(alice, { name: 'bad-vol', volume: 1.5 }, MP3)).status, 400, 'volume above 1');
  assert.equal((await create(alice, { name: 'bad-vol', volume: -0.1 }, MP3)).status, 400, 'negative volume');
  assert.equal((await create(alice, { name: 'bad-vol', volume: 'loud' }, MP3)).status, 400, 'non-numeric volume');
  r = await create(alice, { name: 'no-file' }); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_sound', 'a file is required');
  r = await create(alice, { name: 'png' }, { data: PNG, name: 'x.mp3', type: 'audio/mpeg' }); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_sound', 'bytes are sniffed, not the name or type');
  r = await create(alice, { name: 'text' }, { data: Buffer.from('MZ plainly not audio'), name: 'x.wav', type: 'audio/wav' }); assert.equal(r.body.error, 'invalid_sound');
  r = await create(alice, { name: 'avi' }, { data: AVI, name: 'x.wav', type: 'audio/wav' }); assert.equal(r.status, 400); assert.equal(r.body.error, 'invalid_sound', 'RIFF that is not WAVE is rejected');
  assert.equal(count('SELECT COUNT(*) AS n FROM sounds WHERE guild_id = ?', g.id), 0, 'rejected uploads leave no rows');

  // ---- upload: success shapes and sniffing for every format ----
  w.bus.clear();
  r = await create(alice, { name: 'boing', emoji: '🎺', volume: 0.5 }, MP3);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body).sort(), ['emoji', 'guild_id', 'id', 'name', 'url', 'volume']);
  assert.equal(r.body.guild_id, g.id); assert.equal(r.body.name, 'boing'); assert.equal(r.body.emoji, '🎺'); assert.equal(r.body.volume, 0.5); assert.match(r.body.url, MEDIA);
  const boing = r.body;
  const ev = w.seen((p) => p.t === 'GUILD_SOUNDBOARD_UPDATE')[0];
  assert.ok(ev && ev.guild_id === g.id && ev.d.guild_id === g.id && ev.d.sounds.length === 1 && ev.d.sounds[0].id === boing.id, 'GUILD_SOUNDBOARD_UPDATE goes to the guild with the full list');
  await B.next((f) => f.t === 'GUILD_SOUNDBOARD_UPDATE' && f.d.sounds.some((s) => s.id === boing.id));
  await E.none((f) => f.t === 'GUILD_SOUNDBOARD_UPDATE', 300);
  r = await create(frank, { name: 'sync' }, { data: MP3_SYNC, name: 's.bin', type: 'application/octet-stream' });
  assert.equal(r.status, 201, 'a manage_emojis role may upload; an MPEG frame sync is mp3: ' + JSON.stringify(r.body));
  const sync = r.body; assert.equal(sync.volume, 1, 'volume defaults to 1'); assert.equal(sync.emoji, null, 'emoji defaults to null');
  r = await create(alice, { name: 'oggy' }, { data: OGG, name: 'o.ogg', type: 'audio/ogg' }); assert.equal(r.status, 201, JSON.stringify(r.body)); const ogg = r.body;
  r = await create(alice, { name: 'wavy' }, { data: WAV, name: 'w.wav', type: 'audio/wav' }); assert.equal(r.status, 201, JSON.stringify(r.body)); const wav = r.body;
  r = await create(alice, { name: '  padded  ', volume: 0 }, MP3); assert.equal(r.status, 201); assert.equal(r.body.name, 'padded', 'names are trimmed'); assert.equal(r.body.volume, 0, 'volume 0 is valid');
  const padded = r.body;
  assert.equal((await create(alice, { name: 'ok-vol-one', volume: 1 }, MP3)).status, 201, 'volume 1 is valid');

  // ---- media route ----
  for (const [snd, type, bytes] of [[boing, 'audio/mpeg', MP3_ID3], [sync, 'audio/mpeg', MP3_SYNC], [ogg, 'audio/ogg', OGG], [wav, 'audio/wav', WAV]]) {
    const res = await fetch(w.base + snd.url);
    assert.equal(res.status, 200, 'public, no token needed'); assert.equal(res.headers.get('content-type'), type, 'type for ' + snd.name);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes, 'bytes round trip for ' + snd.name);
  }
  const mres = await fetch(w.base + boing.url);
  assert.equal(mres.headers.get('x-content-type-options'), 'nosniff'); assert.equal(mres.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(mres.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal((await fetch(w.base + '/api/sound-media/' + 'a'.repeat(32))).status, 404, 'unknown id');
  assert.equal((await fetch(w.base + '/api/sound-media/not-hex')).status, 404, 'odd id');

  // ---- size limit ----
  r = await create(alice, { name: 'huge' }, { data: wavOf(KIB512 + 1), name: 'h.wav' });
  assert.equal(r.status, 413); assert.equal(r.body.error, 'payload_too_large', 'over 512 KiB');
  const exact = await create(alice, { name: 'exact' }, { data: wavOf(KIB512), name: 'e.wav' });
  assert.equal(exact.status, 201, 'exactly 512 KiB is fine: ' + JSON.stringify(exact.body));

  // ---- listing ----
  let all = await list(bob);
  assert.ok(Array.isArray(all) && all.length === 7, 'members list the sounds, got ' + all.length);
  assert.ok(sameIds(all.map((s) => s.id), [boing.id, sync.id, ogg.id, wav.id, padded.id, ...all.filter((s) => ['ok-vol-one', 'exact'].includes(s.name)).map((s) => s.id)]));
  assert.equal((await call('GET', `/api/guilds/${g.id}/sounds`, { token: eve.token })).status, 404, 'outsiders cannot list');

  // ---- patch ----
  const pa = (u, sid, body) => call('PATCH', `/api/guilds/${g.id}/sounds/${sid}`, { token: u.token, body });
  assert.equal((await pa(bob, boing.id, { name: 'nope' })).status, 403, 'patch needs manage_emojis');
  assert.equal((await pa(eve, boing.id, { name: 'nope' })).status, 404);
  assert.equal((await pa(alice, boing.id, { name: 'x' })).body.error, 'invalid_name');
  assert.equal((await pa(alice, boing.id, { volume: 2 })).status, 400); assert.equal((await pa(alice, boing.id, { emoji: 'no' })).status, 400);
  assert.equal((await pa(alice, 'does-not-exist', { name: 'fine' })).status, 404, 'unknown sound');
  w.bus.clear();
  r = await pa(alice, boing.id, { name: 'boing2', emoji: '🔔', volume: 0.25 });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.name, 'boing2'); assert.equal(r.body.emoji, '🔔'); assert.equal(r.body.volume, 0.25); assert.equal(r.body.url, boing.url, 'the url is stable');
  assert.ok(w.seen((p) => p.t === 'GUILD_SOUNDBOARD_UPDATE' && p.d.sounds.some((s) => s.name === 'boing2')).length === 1, 'patch dispatches');
  r = await pa(alice, boing.id, { volume: 0.75 }); assert.equal(r.status, 200); assert.equal(r.body.name, 'boing2', 'partial patch keeps other fields'); assert.equal(r.body.emoji, '🔔');
  r = await pa(alice, boing.id, { emoji: null }); assert.equal(r.status, 200); assert.equal(r.body.emoji, null, 'null clears the emoji');

  // ---- playing: not in voice ----
  const SOUND = sync.id;
  r = await play(frank, vc.id, SOUND); assert.equal(r.status, 400); assert.equal(r.body.error, 'not_in_voice', 'frank is not in voice at all');
  assert.equal((await play(eve, vc.id, SOUND)).status, 404, 'outsiders cannot even see the channel');
  assert.equal((await call('POST', `/api/channels/${vc.id}/soundboard`, { body: { sound_id: SOUND } })).status, 401, 'needs auth');
  assert.equal((await play(frank, text.id, SOUND)).body.error, 'not_in_voice', 'a text channel is never a voice channel');
  state(carol, vc);
  assert.equal((await play(carol, vc2.id, SOUND)).body.error, 'not_in_voice', 'in a different voice channel');
  state(gus, vcOther);
  assert.equal((await play(gus, vc.id, SOUND)).body.error, 'not_in_voice', 'in voice in another guild only');

  // ---- playing: deafened and suppressed ----
  state(dave, vc, { deafened: true });
  r = await play(dave, vc.id, SOUND); assert.equal(r.status, 400); assert.equal(r.body.error, 'not_in_voice', 'deafened members cannot play');
  state(dave, vc, { deafened: false });
  state(erin, stage, { suppress: true });
  assert.equal((await play(erin, stage.id, SOUND)).body.error, 'not_in_voice', 'suppressed stage audience cannot play');
  state(erin, stage, { suppress: false });

  // ---- playing: success, event, cooldown ----
  w.bus.clear();
  assert.equal((await play(carol, vc.id, SOUND)).status, 204, 'carol is in the channel');
  const sp = w.seen((p) => p.t === 'SOUNDBOARD_PLAY')[0];
  assert.ok(sp && sp.guild_id === g.id, 'SOUNDBOARD_PLAY goes to the guild');
  assert.deepEqual(sp.d, { guild_id: g.id, channel_id: vc.id, sound_id: SOUND, user_id: carol.id });
  await B.next((f) => f.t === 'SOUNDBOARD_PLAY' && f.d.user_id === carol.id && f.d.sound_id === SOUND);
  await E.none((f) => f.t === 'SOUNDBOARD_PLAY', 300);
  r = await play(carol, vc.id, SOUND);
  assert.equal(r.status, 429); assert.equal(r.body.error, 'rate_limited'); assert.ok(typeof r.body.retry_after === 'number' && r.body.retry_after > 0 && r.body.retry_after <= 3, 'retry_after is within the 3 s window');
  const rl = await fetch(`${w.base}/api/channels/${vc.id}/soundboard`, { method: 'POST', headers: { authorization: 'Bearer ' + carol.token, 'content-type': 'application/json' }, body: JSON.stringify({ sound_id: ogg.id }) });
  assert.equal(rl.status, 429); assert.ok(Number(rl.headers.get('retry-after')) > 0, 'retry-after header, for any sound');
  assert.equal((await play(dave, vc.id, SOUND)).status, 204, 'the cooldown is per user');
  assert.equal((await play(erin, stage.id, ogg.id)).status, 204, 'stage channels work for unsuppressed members');
  state(carol, null);
  assert.equal((await play(carol, vc.id, SOUND)).body.error, 'not_in_voice', 'after leaving, carol is out again (checked before the cooldown)');
  state(carol, vc);

  // ---- wrong guild and unknown sounds ----
  const other = await create(alice, { name: 'foreign' }, MP3, g2.id); assert.equal(other.status, 201);
  assert.equal(await list(alice, g2.id).then((x) => x.length), 1, 'sounds are per guild');
  state(bob, vc);
  r = await play(bob, vc.id, other.body.id); assert.equal(r.status, 404, 'a sound of another guild'); assert.equal(r.body.error, 'not_found');
  assert.equal((await play(bob, vc.id, 'does-not-exist')).status, 404, 'unknown sound');
  assert.ok([400, 404].includes((await play(bob, vc.id, undefined)).status), 'missing sound_id is refused');
  assert.equal((await play(bob, vc.id, SOUND)).status, 204, 'and bob can still play a right one');

  // ---- real voice feature: join with op 4, deafen, leave ----
  assert.equal((await w.op(hank, 4, { channel_id: vc.id, muted: false, deafened: false })).status, 204, 'join via the gateway op');
  assert.equal((await play(hank, vc.id, SOUND)).status, 204, 'the soundboard follows the voice feature: ' + 'hank joined through op 4');
  await H.next((f) => f.t === 'SOUNDBOARD_PLAY' && f.d.user_id === hank.id);
  await sleep(3100);
  assert.equal((await w.op(hank, 4, { channel_id: vc.id, muted: false, deafened: true })).status, 204);
  assert.equal((await play(hank, vc.id, SOUND)).body.error, 'not_in_voice', 'deafened through op 4');
  assert.equal((await w.op(hank, 4, { channel_id: null })).status, 204);
  assert.equal((await play(hank, vc.id, SOUND)).body.error, 'not_in_voice', 'left through op 4');

  // ---- the cooldown runs out ----
  assert.equal((await play(carol, vc.id, SOUND)).status, 204, 'a fresh window');
  assert.equal((await play(carol, vc.id, SOUND)).status, 429);
  await sleep(3100);
  assert.equal((await play(carol, vc.id, SOUND)).status, 204, 'three seconds later carol may play again');

  // ---- delete ----
  const del = (u, sid) => call('DELETE', `/api/guilds/${g.id}/sounds/${sid}`, { token: u.token });
  assert.equal((await del(bob, wav.id)).status, 403); assert.equal((await del(eve, wav.id)).status, 404); assert.equal((await del(alice, 'nope')).status, 404);
  assert.equal((await del(alice, other.body.id)).status, 404, 'cannot delete through another guild');
  w.bus.clear();
  assert.equal((await del(alice, wav.id)).status, 204);
  const du = w.seen((p) => p.t === 'GUILD_SOUNDBOARD_UPDATE')[0];
  assert.ok(du && du.d.sounds.every((s) => s.id !== wav.id), 'delete dispatches the new list');
  assert.equal((await list(bob)).some((s) => s.id === wav.id), false);
  assert.equal((await play(bob, vc.id, wav.id)).status, 404, 'a deleted sound cannot be played');

  // ---- limit of 24 ----
  all = await list(alice);
  for (let i = all.length; i < 24; i++) assert.equal((await create(alice, { name: 'fill-' + i }, MP3)).status, 201, 'fill ' + i);
  assert.equal((await list(alice)).length, 24);
  r = await create(alice, { name: 'one-too-many' }, MP3); assert.equal(r.status, 400); assert.equal(r.body.error, 'limit_reached', 'the 25th is refused');
  assert.equal((await del(alice, sync.id)).status, 204);
  assert.equal((await create(alice, { name: 'room-again' }, MP3)).status, 201, 'deleting makes room');

  // ---- guildExtras on READY and GUILD_CREATE ----
  const A2 = await w.stream(alice);
  assert.equal(A2.ready.d.guilds.find((x) => x.id === g.id).sounds.length, 24, 'READY carries the sounds');
  const late = await w.reg('late'); const L = await w.stream(late);
  await w.join(g.id, alice, late);
  const gc = await L.next((f) => f.t === 'GUILD_CREATE' && f.d.guild.id === g.id);
  assert.equal(gc.d.sounds.length, 24, 'GUILD_CREATE carries the sounds');

  // ---- cleanup with the guild ----
  assert.ok(count('SELECT COUNT(*) AS n FROM sounds WHERE guild_id = ?', g.id) === 24);
  assert.equal(app.store.deleteGuild(g.id), true);
  assert.equal(count('SELECT COUNT(*) AS n FROM sounds WHERE guild_id = ?', g.id), 0, 'deleting the guild removes its sounds');

  console.log('w4-soundboard check passed');
} finally {
  if (w) await w.closeStreams();
  if (app) app.close();
  rmDir(dir);
}
