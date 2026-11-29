// Shared plumbing for the feature checks.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assert, listen, client, sse, isDispatch, tap, ISO } from '../lib.mjs';

export { assert, listen, client, sse, isDispatch, tap, ISO };

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const tmpDir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `parley-check-${tag}-`));
export const rmDir = (dir) => fs.rmSync(dir, { recursive: true, force: true });
export const sorted = (arr) => [...arr].map(String).sort();
export const uid = (a) => (a && typeof a === 'object' ? String(a.id) : String(a));
// true when two id lists hold the same ids, ignoring order
export const sameIds = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
// numeric compare of decimal-string ids
export const idGt = (a, b) => BigInt(a) > BigInt(b);

// A 1x1 PNG plus minimal byte prefixes for the other sniffed types.
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
export const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(40, 1)]);
export const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 2)]);
export const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([48, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(40, 3)]);

// multipart upload of one to many files to POST /api/channels/:id/attachments
export async function upload(base, token, channelId, files) {
  const fd = new FormData();
  for (const f of files) fd.append('file', new Blob([f.data], { type: f.type || 'application/octet-stream' }), f.name);
  const res = await fetch(`${base}/api/channels/${channelId}/attachments`, { method: 'POST', headers: token ? { authorization: 'Bearer ' + token } : {}, body: fd });
  const text = await res.text(); let body = null; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body, headers: res.headers };
}

// Builds the test world around an app: listening server, REST caller, bus tap and helpers.
export async function world(app) {
  const base = await listen(app.server);
  const call = client(base);
  const open = [];
  const bus = tap(app.bus);
  const w = {
    app, base, call, bus, open,
    async reg(name) {
      const r = await call('POST', '/api/auth/register', { body: { username: name, password: 'password-' + name } });
      assert.equal(r.status, 201, 'register ' + name);
      return { name, token: r.body.token, id: r.body.user.id, user: r.body.user };
    },
    async join(guildId, owner, member) {
      const inv = await call('POST', `/api/guilds/${guildId}/invites`, { token: owner.token });
      assert.equal(inv.status, 201, 'invite');
      const j = await call('POST', `/api/invites/${inv.body.code}`, { token: member.token });
      assert.equal(j.status, 200, 'join ' + member.name);
    },
    async guild(owner, name, ...members) {
      const g = await call('POST', '/api/guilds', { token: owner.token, body: { name } });
      assert.equal(g.status, 201, 'create guild');
      const channels = (await call('GET', `/api/guilds/${g.body.id}/channels`, { token: owner.token })).body;
      for (const m of members) await w.join(g.body.id, owner, m);
      return { ...g.body, general: channels[0], channels };
    },
    async channel(owner, guildId, name, type) {
      const r = await call('POST', `/api/guilds/${guildId}/channels`, { token: owner.token, body: type ? { name, type } : { name } });
      assert.equal(r.status, 201, 'create channel ' + name);
      return r.body;
    },
    async stream(user) {
      const s = await sse(base + '/gateway?token=' + encodeURIComponent(user.token));
      open.push(s);
      s.ready = await s.next(isDispatch('READY'));
      return s;
    },
    async op(user, op, d) {
      const res = await fetch(base + '/gateway/ops', { method: 'POST', headers: { ...(user ? { authorization: 'Bearer ' + user.token } : {}), 'content-type': 'application/json' }, body: JSON.stringify({ op, d }) });
      const text = await res.text(); let body = null; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
      return { status: res.status, body };
    },
    send(user, channelId, content, extra = {}) {
      return call('POST', `/api/channels/${channelId}/messages`, { token: user.token, body: { content, ...extra } });
    },
    async msg(user, channelId, content, extra = {}) {
      const r = await w.send(user, channelId, content, extra);
      assert.equal(r.status, 201, 'send message: ' + JSON.stringify(r.body));
      return r.body;
    },
    // dispatches seen on the bus so far matching the predicate
    seen(pred) { return bus.seen.filter(pred); },
    async closeStreams() { await Promise.all(open.map((s) => s.close())); open.length = 0; },
  };
  return w;
}
