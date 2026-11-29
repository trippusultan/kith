import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../server/index.js';
import { run } from '../../../examples/echo-bot.mjs';
import { slashQuery, matchCommands, collectOptions, checkAppForm, errorText, addableGuilds, usedText } from '../../../client/features/bots.js';

test('client helpers', () => {
  assert.equal(slashQuery('/ec'), 'ec'); assert.equal(slashQuery('/'), ''); assert.equal(slashQuery('/echo hi'), null); assert.equal(slashQuery('hi'), null);
  const cmds = [{ name: 'roll' }, { name: 'echo' }, { name: 'reecho' }];
  assert.deepEqual(matchCommands(cmds, 'ec').map((c) => c.name), ['echo', 'reecho']);
  assert.deepEqual(matchCommands(cmds, 'zz'), []);
  assert.equal(matchCommands(cmds, '', 2).length, 2);
  const cmd = { options: [{ name: 'text', required: true }, { name: 'loud', required: false }] };
  assert.deepEqual(collectOptions(cmd, { text: ' hi ', loud: '' }), { text: 'hi' });
  assert.throws(() => collectOptions(cmd, { text: ' ' }), /text/);
  assert.throws(() => collectOptions(cmd, { text: 'x'.repeat(1001) }), /1000/);
  assert.equal(checkAppForm({ name: 'A', username: 'ab' }), null);
  assert.ok(checkAppForm({ name: '', username: 'ab' })); assert.ok(checkAppForm({ name: 'A', username: 'a b' }));
  assert.match(errorText({ error: 'username_taken' }), /taken/);
  assert.deepEqual(addableGuilds([{ id: 1 }, { id: 2 }], (p, g) => g.id === 2).map((g) => g.id), [2]);
  assert.equal(usedText('bob', 'echo'), 'bob used /echo');
});

async function boot(features) {
  const app = createApp({ dbFile: ':memory:', features });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, path, token, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body && JSON.stringify(body) });
    const t = await res.text();
    return { status: res.status, body: t ? JSON.parse(t) : null };
  };
  return { app, base, call };
}

test('bots without moderation: loads, creates, adds, deletes', async () => {
  const { app, call } = await boot(['bots']);
  try {
    const u = (await call('POST', '/api/auth/register', null, { username: 'owner1', password: 'password-owner1' })).body;
    const g = (await call('POST', '/api/guilds', u.token, { name: 'G' })).body;
    const a = (await call('POST', '/api/applications', u.token, { name: 'B', username: 'botone' })).body;
    assert.equal((await call('POST', `/api/guilds/${g.id}/bots`, u.token, { application_id: a.id })).status, 204);
    assert.equal((await call('POST', '/api/applications', a.token, { name: 'X', username: 'botx' })).status, 403, 'bots cannot create apps');
    assert.equal((await call('DELETE', `/api/applications/${a.id}`, u.token)).status, 204);
  } finally { app.close(); }
});

test('echo bot end to end', async () => {
  const { app, base, call } = await boot(['moderation', 'bots']);
  const ac = new AbortController();
  try {
    const u = (await call('POST', '/api/auth/register', null, { username: 'human1', password: 'password-human1' })).body;
    const g = (await call('POST', '/api/guilds', u.token, { name: 'G' })).body;
    const ch = (await call('GET', `/api/guilds/${g.id}/channels`, u.token)).body[0];
    const a = (await call('POST', '/api/applications', u.token, { name: 'Echo', username: 'echobot' })).body;
    await call('POST', `/api/guilds/${g.id}/bots`, u.token, { application_id: a.id });
    const logs = [];
    const done = run({ url: base, token: a.token, signal: ac.signal, log: (m) => logs.push(m) }).catch(() => {});
    for (let i = 0; i < 100 && !logs.some((l) => l.startsWith('connected')); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(logs.includes('commands registered') && logs.some((l) => l.startsWith('connected')), logs.join('|'));
    const cmd = (await call('GET', `/api/guilds/${g.id}/commands`, u.token)).body.find((c) => c.name === 'echo');
    assert.equal((await call('POST', `/api/channels/${ch.id}/interactions`, u.token, { command_id: cmd.id, options: { text: 'hello', loud: 'y' } })).status, 204);
    let reply;
    for (let i = 0; i < 100 && !reply; i++) {
      await new Promise((r) => setTimeout(r, 50));
      reply = (await call('GET', `/api/channels/${ch.id}/messages`, u.token)).body.find((m) => m.interaction);
    }
    assert.ok(reply, 'the bot replied');
    assert.equal(reply.content, 'HELLO'); assert.equal(reply.author.bot, true); assert.equal(reply.interaction.command_name, 'echo'); assert.equal(reply.interaction.user.id, u.user.id);
    // resetting the token ends the bot's stream; the old token is dead
    assert.equal((await call('POST', `/api/applications/${a.id}/reset-token`, u.token)).status, 200);
    await Promise.race([done, new Promise((r) => setTimeout(r, 4000))]);
    assert.ok(logs.some((l) => /rejected|disconnected/.test(l)), logs.join('|'));
  } finally { ac.abort(); app.close(); }
});
