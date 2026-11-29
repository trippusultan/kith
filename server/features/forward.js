// Message forwarding (FEATURES.md 3.15.13). Body `forward: { channel_id, message_id }` copies content and attachments;
// decoration forwarded_from: null | { channel_id, guild_id, message_id, author }.
import fs from 'node:fs';
import path from 'node:path';
import { newFileId, uploadsDir } from './uploads.js';

const MAX_INT64 = (1n << 63n) - 1n;
const key = (id) => (/^\d{1,19}$/.test(String(id)) && BigInt(id) <= MAX_INT64 ? BigInt(id) : null);

export function setup({ db, store, hooks, helpers, dataDir, HttpError }) {
  db.exec(`CREATE TABLE IF NOT EXISTS forwards (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    channel_id TEXT NOT NULL, guild_id TEXT, source_message_id TEXT NOT NULL, author_id TEXT NOT NULL)`);
  const insert = db.prepare('INSERT OR REPLACE INTO forwards (message_id, channel_id, guild_id, source_message_id, author_id) VALUES (?, ?, ?, ?, ?)');
  const hasTable = (name) => !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  const dir = uploadsDir(dataDir);

  const invalid = () => new HttpError(400, 'invalid_forward', 'forward needs channel_id and message_id of a message with text or files.');
  const pending = new WeakMap(); // create body -> { source, files } from validateMessage to afterMessageCreate

  const filesOf = (id) => (hasTable('attachments')
    ? db.prepare('SELECT id, filename, content_type, size FROM attachments WHERE message_id = ? ORDER BY position, id').all(String(id)) : []);

  hooks.validateMessage.push(({ user, body, draft }) => {
    const f = body?.forward;
    if (f === undefined || f === null) return;
    if (typeof f !== 'object' || Array.isArray(f) || typeof f.channel_id !== 'string' || typeof f.message_id !== 'string') throw invalid();
    const { channel } = helpers.channelFor(user, f.channel_id); // 404 unless the caller can read the source channel
    if (channel.type === 'voice') throw new HttpError(404, 'not_found', 'Not found.');
    const source = helpers.messageIn(channel, f.message_id);
    const files = filesOf(source.id);
    if (!source.content && !files.length) throw invalid();
    draft.content = source.content;
    draft.allowEmpty = true;
    pending.set(body, { source, channel, files });
  });

  hooks.afterMessageCreate.push(({ message, body }) => {
    const p = pending.get(body);
    if (!p) return;
    pending.delete(body);
    insert.run(key(message.id), p.channel.id, p.channel.guild_id, p.source.id, p.source.author.id);
    // Each copy gets its own id and file name, so deleting either message never removes the other's files. The name is a
    // hard link to the same bytes: instant at any size and no extra disk (attachments are never rewritten in place).
    if (!p.files.length) return;
    const cid = message.channel_id;
    const copy = db.prepare(`INSERT INTO attachments (id, uploader_id, channel_id, message_id, filename, content_type, size, created_at, position)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    p.files.forEach((a, i) => {
      const id = newFileId();
      try {
        fs.linkSync(path.join(dir, a.id), path.join(dir, id));
      } catch (err) {
        if (err?.code === 'ENOENT') return; // the original file is gone: forward the rest
        try { fs.copyFileSync(path.join(dir, a.id), path.join(dir, id)); } catch { return; } // no hard links on this disk
      }
      try {
        copy.run(id, message.author.id, cid, String(message.id), a.filename, a.content_type, a.size, new Date().toISOString(), i);
      } catch (err) { fs.rm(path.join(dir, id), { force: true }, () => {}); throw err; }
    });
  });

  hooks.decorateMessages.push((messages) => {
    const keys = messages.map((m) => key(m.id)).filter((k) => k !== null);
    const by = new Map();
    for (let i = 0; i < keys.length; i += 400) {
      const slice = keys.slice(i, i + 400);
      for (const r of db.prepare(`SELECT CAST(message_id AS TEXT) AS id, channel_id, guild_id, source_message_id, author_id
        FROM forwards WHERE message_id IN (${slice.map(() => '?').join(',')})`).all(...slice)) by.set(r.id, r);
    }
    for (const m of messages) {
      const r = by.get(String(m.id));
      const u = r && store.getUser(r.author_id);
      m.forwarded_from = r
        ? { channel_id: r.channel_id, guild_id: r.guild_id, message_id: r.source_message_id, author: u ? { id: u.id, username: u.username } : { id: r.author_id, username: 'unknown' } }
        : null;
    }
  });
}
