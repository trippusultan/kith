import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../../server/index.js';
import { isoOf } from '../../../server/features/events.js';
import { buildEvent, toLocalInput, fromLocalInput, openEvents, applyDispatch, justStarted, whenLabel, actionsFor, chipLabel } from '../../../client/features/events.js';

const ev = (id, start, status = 'scheduled', extra = {}) => ({ id, guild_id: 'g', name: id, start_at: start, status, ...extra });

test('client: local input round-trips and body building validates', () => {
  const iso = '2031-05-06T07:08:00.000Z';
  assert.equal(fromLocalInput(toLocalInput(iso)), iso);
  assert.equal(fromLocalInput('soon'), null);
  const now = Date.parse('2030-01-01T00:00:00Z');
  const base = { name: ' Movie ', description: '', where: { kind: 'voice', id: '9' }, location: '', start: toLocalInput('2031-01-01T10:00:00Z'), end: '' };
  const ok = buildEvent(base, null, now);
  assert.deepEqual(ok.body, { name: 'Movie', description: '', end_at: null, location_type: 'voice', start_at: '2031-01-01T10:00:00.000Z', channel_id: '9', location: null });
  assert.equal(buildEvent({ ...base, name: ' ' }, null, now).field, 'name');
  assert.equal(buildEvent({ ...base, start: toLocalInput('2029-01-01T10:00:00Z') }, null, now).field, 'start');
  assert.equal(buildEvent({ ...base, end: toLocalInput('2031-01-01T09:00:00Z') }, null, now).field, 'end');
  assert.equal(buildEvent({ ...base, where: { kind: 'voice' } }, null, now).field, 'where');
  const ext = { ...base, where: { kind: 'external' }, location: 'Pier' };
  assert.equal(buildEvent(ext, null, now).field, 'end', 'external needs an end');
  assert.equal(buildEvent({ ...ext, end: toLocalInput('2031-01-01T12:00:00Z') }, null, now).body.location, 'Pier');
  // editing keeps an unchanged (even past) start out of the body
  const cur = { start_at: '2031-01-01T10:00:00.000Z' };
  assert.equal('start_at' in buildEvent(base, cur, Date.parse('2032-01-01T00:00:00Z')).body, false);
});

test('client: list order, dispatch reducer and start toast', () => {
  const m = new Map();
  const by = new Map([['g', m]]);
  applyDispatch(by, 'GUILD_EVENT_CREATE', ev('b', '2031-02-01T00:00:00.000Z'));
  applyDispatch(by, 'GUILD_EVENT_CREATE', ev('a', '2031-01-01T00:00:00.000Z'));
  assert.deepEqual(openEvents(m).map((e) => e.id), ['a', 'b']);
  const change = applyDispatch(by, 'GUILD_EVENT_UPDATE', ev('a', '2031-01-01T00:00:00.000Z', 'active'));
  assert.equal(justStarted(change, new Set(['a'])), true);
  assert.equal(justStarted(change, new Set()), false);
  applyDispatch(by, 'GUILD_EVENT_UPDATE', ev('a', '2031-01-01T00:00:00.000Z', 'completed'));
  assert.deepEqual(openEvents(m).map((e) => e.id), ['b'], 'completed events leave the list');
  applyDispatch(by, 'GUILD_EVENT_CREATE', ev('c', '2031-03-01T00:00:00.000Z', 'scheduled', { channel_id: 'vc' }));
  applyDispatch(by, 'CHANNEL_DELETE', { id: 'vc' });
  assert.deepEqual(openEvents(m).map((e) => e.id), ['b'], 'events of a deleted channel go');
  assert.equal(applyDispatch(by, 'GUILD_EVENT_DELETE', { id: 'b', guild_id: 'g' }).after, null);
  assert.equal(applyDispatch(by, 'GUILD_EVENT_CREATE', null), null, 'odd payloads are ignored');
});

test('client: labels and actions', () => {
  assert.equal(whenLabel(ev('x', '2031-01-01T00:00:00Z', 'active')), 'Happening now');
  assert.equal(chipLabel(1), '1 upcoming event');
  assert.equal(chipLabel(3), '3 upcoming events');
  assert.deepEqual(actionsFor(ev('x', 't', 'scheduled'), true), ['start', 'cancel', 'edit', 'delete']);
  assert.deepEqual(actionsFor(ev('x', 't', 'active'), true), ['end', 'edit', 'delete']);
  assert.deepEqual(actionsFor(ev('x', 't', 'scheduled'), false), []);
});

test('server: isoOf is strict', () => {
  assert.equal(isoOf('2031-01-01T00:00:00Z'), '2031-01-01T00:00:00.000Z');
  assert.equal(isoOf('tomorrow'), null);
  assert.equal(isoOf(5), null);
  assert.equal(isoOf('2031-13-45'), null);
});

test('server: lifecycle, stage by type name, visibility and the end sweep', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-ev-'));
  const stageType = { name: 'stagetype', setup(api) { api.hooks.channelTypes.stage = { text: false }; } };
  const app = createApp({ dbFile: ':memory:', dataDir: dir, features: ['moderation', stageType, 'events'], config: { events: { sweepMs: 25 } } });
  try {
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const call = async (method, p, token, body) => {
      const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const t = await res.text();
      return { status: res.status, body: t ? JSON.parse(t) : null };
    };
    const reg = async (u) => (await call('POST', '/api/auth/register', null, { username: u, password: 'password-' + u })).body;
    const owner = await reg('olga'); const guest = await reg('gus'); const out = await reg('otto');
    const g = (await call('POST', '/api/guilds', owner.token, { name: 'G' })).body;
    const inv = (await call('POST', `/api/guilds/${g.id}/invites`, owner.token)).body;
    await call('POST', `/api/invites/${inv.code}`, guest.token);
    const stage = (await call('POST', `/api/guilds/${g.id}/channels`, owner.token, { name: 's', type: 'stage' })).body;
    const T = (m) => new Date(Date.now() + m * 60000).toISOString();

    const made = await call('POST', `/api/guilds/${g.id}/events`, owner.token, { name: 'Talk', start_at: T(5), location_type: 'stage', channel_id: stage.id });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await call('GET', `/api/guilds/${g.id}/events`, out.token)).status, 404);
    assert.equal((await call('PUT', `/api/events/${made.body.id}/rsvp`, guest.token)).status, 204);
    assert.equal((await call('GET', `/api/events/${made.body.id}`, guest.token)).body.interested_count, 1);

    // an active event whose end has passed completes by itself (sweepMs 25)
    const soon = await call('POST', `/api/guilds/${g.id}/events`, owner.token, { name: 'Short', start_at: T(5), end_at: T(6), location_type: 'external', location: 'Pier' });
    assert.equal((await call('PATCH', `/api/events/${soon.body.id}`, owner.token, { status: 'active' })).body.status, 'active');
    app.store.db.prepare('UPDATE guild_events SET end_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), soon.body.id);
    for (let i = 0; i < 40; i++) {
      if ((await call('GET', `/api/events/${soon.body.id}`, owner.token)).body.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal((await call('GET', `/api/events/${soon.body.id}`, owner.token)).body.status, 'completed');
    assert.deepEqual((await call('GET', `/api/guilds/${g.id}/events`, guest.token)).body.map((e) => e.id), [made.body.id]);

    // deleting the event's channel removes the event (cascade)
    assert.equal(app.store.deleteChannel(stage.id), true);
    assert.deepEqual((await call('GET', `/api/guilds/${g.id}/events`, owner.token)).body, []);
  } finally { app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
