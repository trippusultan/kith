import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { parsePoll, parseVote } from '../../../server/features/polls.js';
import { buildPoll, isClosed, myAnswers, nextAnswers, percent, timeLeft } from '../../../client/features/polls.js';
import { forwardTargets, forwardedLabel } from '../../../client/features/forward.js';
import { parseAppearance, resolveTheme } from '../../../client/features/themes.js';

const text = (v, max) => { if (typeof v !== 'string') return null; const s = v.trim(); return s.length >= 1 && s.length <= max ? s : null; };

test('parsePoll validates every limit', () => {
  const ok = parsePoll({ question: ' Lunch? ', answers: [' a ', 'b'] }, text);
  assert.deepEqual(ok, { question: 'Lunch?', answers: ['a', 'b'], duration_hours: 24, multiselect: false });
  assert.ok(parsePoll({ question: 'q'.repeat(300), answers: ['x'.repeat(55)], duration_hours: 168, multiselect: true }, text));
  for (const bad of [null, 'poll', [], {}, { question: '', answers: ['a'] }, { question: 'q'.repeat(301), answers: ['a'] },
    { question: 'q', answers: [] }, { question: 'q', answers: Array(11).fill('a') }, { question: 'q', answers: [''] }, { question: 'q', answers: [5] },
    { question: 'q', answers: ['x'.repeat(56)] }, { question: 'q', answers: 'a' }, { question: 'q', answers: ['a'], duration_hours: 0 },
    { question: 'q', answers: ['a'], duration_hours: 169 }, { question: 'q', answers: ['a'], duration_hours: 1.5 },
    { question: 'q', answers: ['a'], duration_hours: '2' }, { question: 'q', answers: ['a'], multiselect: 'yes' }]) {
    assert.equal(parsePoll(bad, text), null, JSON.stringify(bad));
  }
});

test('parseVote', () => {
  assert.deepEqual(parseVote([1], 3, false), [1]);
  assert.deepEqual(parseVote([0, 2], 3, true), [0, 2]);
  assert.deepEqual(parseVote([2, 2], 3, false), [2]);
  for (const [ids, multi] of [[[0, 1], false], [[3], false], [[-1], true], [['0'], true], [[1.5], true], [[], true], ['0', true], [null, true], [Array(11).fill(0), true]]) {
    assert.equal(parseVote(ids, 3, multi), null, JSON.stringify(ids));
  }
});

test('poll client helpers', () => {
  const poll = { multiselect: false, closed: false, expires_at: new Date(Date.now() + 5400000).toISOString(),
    answers: [{ id: 0, text: 'a', votes: 3, voters: ['u1', 'u2', 'u3'] }, { id: 1, text: 'b', votes: 1, voters: ['u4'] }] };
  assert.deepEqual(myAnswers(poll, 'u4'), [1]);
  assert.deepEqual(myAnswers(poll, 'nobody'), []);
  assert.equal(percent(poll, poll.answers[0]), 75);
  assert.equal(percent({ answers: [{ votes: 0 }] }, { votes: 0 }), 0);
  assert.deepEqual(nextAnswers(poll, [1], 0), [0]);
  assert.deepEqual(nextAnswers(poll, [1], 1), [], 'clicking your answer withdraws it');
  const multi = { ...poll, multiselect: true };
  assert.deepEqual(nextAnswers(multi, [2], 0), [0, 2]);
  assert.deepEqual(nextAnswers(multi, [0, 2], 0), [2]);
  assert.equal(isClosed(poll), false);
  assert.equal(isClosed({ ...poll, closed: true }), true);
  assert.equal(isClosed({ ...poll, expires_at: new Date(Date.now() - 1000).toISOString() }), true);
  const now = Date.parse('2030-01-01T00:00:00Z');
  const at = (ms) => new Date(now + ms).toISOString();
  assert.equal(timeLeft(at(-1), now), 'Closed');
  assert.equal(timeLeft(at(30000), now), 'Less than a minute left');
  assert.equal(timeLeft(at(60000), now), '1 minute left');
  assert.equal(timeLeft(at(150000), now), '3 minutes left');
  assert.equal(timeLeft(at(3 * 3600000 + 5), now), '3 hours left');
  assert.equal(timeLeft(at(3600000), now), '1 hour left');
  assert.equal(timeLeft(at(72 * 3600000), now), '3 days left');
  assert.equal(timeLeft('nonsense', now), 'Closed');
  assert.deepEqual(buildPoll({ question: ' Q ', answers: [' a', '', 'b '], hours: '4', multiselect: 1 }), { poll: { question: 'Q', answers: ['a', 'b'], duration_hours: 4, multiselect: true } });
  assert.match(buildPoll({ question: '', answers: ['a', 'b'] }).error, /question/);
  assert.match(buildPoll({ question: 'Q', answers: ['a', ' '] }).error, /two answers/);
  assert.match(buildPoll({ question: 'Q', answers: Array(11).fill('a') }).error, /at most 10/);
  assert.match(buildPoll({ question: 'Q', answers: ['a', 'x'.repeat(56)] }).error, /55/);
});

test('forward client helpers', () => {
  const channels = new Map([
    ['1', { id: '1', guild_id: 'g1', name: 'general', type: 'text', position: 0 }],
    ['2', { id: '2', guild_id: 'g1', name: 'random', type: 'text', position: 1 }],
    ['3', { id: '3', guild_id: 'g1', name: 'lounge', type: 'voice', position: 2 }],
    ['4', { id: '4', guild_id: 'g2', name: 'news', type: 'text', position: 0 }],
    ['5', { id: '5', guild_id: null, name: '', type: 'dm' }],
    ['6', { id: '6', guild_id: 'g1', name: 'thread', type: 'thread' }],
    ['7', { id: '7', guild_id: 'gone', name: 'orphan', type: 'text' }],
  ]);
  const guilds = new Map([['g1', { name: 'Home' }], ['g2', { name: 'Annex' }]]);
  const titleOf = (c) => (c.type === 'dm' ? 'Bob' : c.name);
  const all = forwardTargets({ channels, guilds, guildId: 'g2', titleOf });
  assert.deepEqual(all.map((t) => t.id), ['5', '4', '1', '2'], 'DMs first, then the current guild, voice and threads left out');
  assert.deepEqual(all.map((t) => t.label), ['Bob', '#news', '#general', '#random']);
  assert.deepEqual(forwardTargets({ channels, guilds, guildId: 'g1', query: 'ANN', titleOf }).map((t) => t.id), ['4'], 'the query also matches the guild name');
  assert.deepEqual(forwardTargets({ channels, guilds, guildId: 'g1', query: 'zzz', titleOf }), []);
  assert.equal(forwardedLabel({ channel_id: '1' }, channels, titleOf), 'Forwarded from #general');
  assert.equal(forwardedLabel({ channel_id: '5' }, channels, titleOf), 'Forwarded from Bob');
  assert.equal(forwardedLabel({ channel_id: 'unknown' }, channels, titleOf), 'Forwarded message');
  assert.equal(forwardedLabel(null, channels, titleOf), 'Forwarded message');
});

test('appearance parsing and theme resolution', () => {
  assert.deepEqual(parseAppearance(null), { theme: 'auto', size: 15, compact: false });
  assert.deepEqual(parseAppearance('not json'), { theme: 'auto', size: 15, compact: false });
  assert.deepEqual(parseAppearance(JSON.stringify({ theme: 'light', size: 99, compact: true })), { theme: 'light', size: 18, compact: true });
  assert.deepEqual(parseAppearance({ theme: 'neon', size: '15', compact: 'yes' }), { theme: 'auto', size: 15, compact: false });
  assert.equal(parseAppearance({ size: 3 }).size, 14);
  assert.equal(resolveTheme('auto', true), 'light');
  assert.equal(resolveTheme('auto', false), 'lamplight');
  assert.equal(resolveTheme('dusk', true), 'dusk', 'a chosen theme beats the device preference');
  assert.equal(resolveTheme('bogus', false), 'lamplight');
});

/* ---- contrast ---- */

const lin = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const rgb = (hex) => { const n = parseInt(hex.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const luminance = (hex) => { const [r, g, b] = rgb(hex).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
/** WCAG contrast ratio of two #rrggbb colours. */
export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const read = (rel) => fs.readFileSync(new URL('../../../client/' + rel, import.meta.url), 'utf8');
const tokens = (css, selector) => {
  const at = css.indexOf(selector + ' {');
  assert.ok(at >= 0, 'missing ' + selector);
  const body = css.slice(at, css.indexOf('}', at));
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\b/g)].map((m) => [m[1], m[2]]));
};

test('contrast function matches known values', () => {
  assert.ok(Math.abs(contrast('#000000', '#ffffff') - 21) < 0.01);
  assert.ok(Math.abs(contrast('#777777', '#ffffff') - 4.48) < 0.02);
  assert.equal(contrast('#123456', '#123456'), 1);
});

// Every palette: Graphite (the core palette in style.css :root), Midnight (dusk) and Daylight (light).
test('every theme keeps text readable (at least 4.5 to 1)', () => {
  const themes = { graphite: tokens(read('style.css'), ':root'), dusk: tokens(read('style.css'), 'html[data-theme="dusk"]'), light: tokens(read('style.css'), 'html[data-theme="light"]') };
  const grounds = ['hearth', 'recess', 'ground', 'raise', 'raise-2'];
  for (const [name, t] of Object.entries(themes)) {
    for (const k of [...grounds, 'text', 'muted', 'faint', 'accent', 'accent-hi', 'ink', 'honey', 'rose']) assert.ok(t[k], `${name} defines --${k}`);
    const check = (fg, bg) => assert.ok(contrast(t[fg], t[bg]) >= 4.5, `${name}: ${fg} ${t[fg]} on ${bg} ${t[bg]} is ${contrast(t[fg], t[bg]).toFixed(2)}`);
    for (const bg of grounds) for (const fg of ['text', 'muted', 'faint']) check(fg, bg);
    for (const bg of ['recess', 'ground', 'raise']) for (const fg of ['accent', 'accent-hi', 'honey', 'rose']) check(fg, bg);
    check('ink', 'accent'); check('ink', 'accent-hi'); check('ink', 'rose'); check('ink', 'honey');
  }
});

/* ---- over HTTP ---- */

test('polls and forwarding over HTTP', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-polls-'));
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['uploads', 'polls', 'forward'] });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, url, token, body) => {
    const res = await fetch(base + url, { method, headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const raw = await res.text();
    return { status: res.status, body: raw ? JSON.parse(raw) : null };
  };
  try {
    const reg = async (n) => (await call('POST', '/api/auth/register', null, { username: n, password: 'password-' + n })).body;
    const alice = await reg('alice'); const bob = await reg('bob'); const eve = await reg('eve');
    const guild = (await call('POST', '/api/guilds', alice.token, { name: 'G' })).body;
    const ch = (await call('GET', `/api/guilds/${guild.id}/channels`, alice.token)).body[0].id;
    const code = (await call('POST', `/api/guilds/${guild.id}/invites`, alice.token)).body.code;
    await call('POST', `/api/invites/${code}`, bob.token);
    const send = (u, cid, extra) => call('POST', `/api/channels/${cid}/messages`, u.token, { content: '', ...extra });
    const poll = (await send(alice, ch, { poll: { question: 'Q?', answers: ['a', 'b'], multiselect: false } })).body;
    const votes = `/api/channels/${ch}/messages/${poll.id}/poll/votes`;
    assert.equal(poll.poll.answers.length, 2);
    assert.equal((await call('PUT', votes, bob.token, { answer_ids: [1] })).status, 204);
    assert.equal((await call('PUT', votes, bob.token, { answer_ids: [0] })).status, 204);
    let now = (await call('GET', `/api/channels/${ch}/messages`, alice.token)).body.find((m) => m.id === poll.id).poll;
    assert.deepEqual(now.answers.map((a) => a.votes), [1, 0], 'a second vote replaces the first');
    assert.equal((await call('PUT', votes, eve.token, { answer_ids: [0] })).status, 404);
    assert.equal((await call('PUT', votes, bob.token, { answer_ids: [] })).body.error, 'invalid_vote');
    assert.equal((await call('GET', `/api/channels/${ch}/messages/${poll.id}/poll/votes`, bob.token)).status, 405);
    assert.equal((await call('POST', `/api/channels/${ch}/messages/${(await send(bob, ch, { content: 'plain' })).body.id}/poll/close`, bob.token)).status, 404, 'a message without a poll');
    assert.equal((await call('DELETE', votes, bob.token)).status, 204);
    now = (await call('GET', `/api/channels/${ch}/messages`, alice.token)).body.find((m) => m.id === poll.id).poll;
    assert.deepEqual(now.answers.map((a) => a.votes), [0, 0]);
    assert.equal((await call('POST', `/api/channels/${ch}/messages/${poll.id}/poll/close`, bob.token)).status, 403);
    assert.equal((await call('POST', `/api/channels/${ch}/messages/${poll.id}/poll/close`, alice.token)).status, 200);
    assert.equal((await call('POST', `/api/channels/${ch}/messages/${poll.id}/poll/close`, alice.token)).status, 200, 'closing twice is fine');
    assert.equal((await call('DELETE', votes, bob.token)).body.error, 'poll_closed');
    // an empty poll message needs a poll; a bad poll leaves nothing behind
    assert.equal((await send(alice, ch, {})).body.error, 'invalid_content');
    const before = (await call('GET', `/api/channels/${ch}/messages`, alice.token)).body.length;
    assert.equal((await send(alice, ch, { poll: { question: 'x', answers: [] } })).body.error, 'invalid_poll');
    assert.equal((await call('GET', `/api/channels/${ch}/messages`, alice.token)).body.length, before);
    // deleting the message removes the poll rows
    assert.equal((await call('DELETE', `/api/channels/${ch}/messages/${poll.id}`, alice.token)).status, 204);
    assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM polls').get().n, 0);
    assert.equal(app.store.db.prepare('SELECT COUNT(*) AS n FROM poll_votes').get().n, 0);

    // ---- forwarding, with a file ----
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const form = new FormData();
    form.append('file', new Blob([png], { type: 'image/png' }), 'pic.png');
    const up = await fetch(`${base}/api/channels/${ch}/attachments`, { method: 'POST', headers: { authorization: 'Bearer ' + alice.token }, body: form });
    const [att] = await up.json();
    const orig = (await call('POST', `/api/channels/${ch}/messages`, alice.token, { content: 'with a picture', attachment_ids: [att.id] })).body;
    const second = (await call('POST', `/api/guilds/${guild.id}/channels`, alice.token, { name: 'second' })).body;
    const fw = (await send(bob, second.id, { forward: { channel_id: ch, message_id: orig.id } })).body;
    assert.equal(fw.content, 'with a picture');
    assert.equal(fw.forwarded_from.author.username, 'alice');
    const fresh = (await call('GET', `/api/channels/${second.id}/messages`, bob.token)).body[0];
    assert.equal(fresh.attachments.length, 1);
    assert.notEqual(fresh.attachments[0].id, att.id, 'the copy has its own file');
    assert.equal(fresh.attachments[0].filename, 'pic.png');
    assert.equal((await fetch(base + fresh.attachments[0].url)).status, 200);
    // the copy outlives the original and its file
    await call('DELETE', `/api/channels/${ch}/messages/${orig.id}`, alice.token);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await fetch(base + fresh.attachments[0].url)).status, 200, 'deleting the source keeps the copy file');
    assert.equal((await fetch(base + att.url)).status, 404);
    // malformed forwards and empty sources
    assert.equal((await send(bob, second.id, { forward: 'x' })).body.error, 'invalid_forward');
    assert.equal((await send(bob, second.id, { forward: { channel_id: ch } })).body.error, 'invalid_forward');
    const pollOnly = (await send(alice, ch, { poll: { question: 'q', answers: ['a'] } })).body;
    assert.equal((await send(bob, second.id, { forward: { channel_id: ch, message_id: pollOnly.id } })).body.error, 'invalid_forward', 'a message with nothing to copy');
    assert.equal((await send(eve, second.id, { forward: { channel_id: ch, message_id: pollOnly.id } })).status, 404);
  } finally {
    await new Promise((r) => app.server.close(r));
    app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
