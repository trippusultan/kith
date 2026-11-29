// Custom emoji (FEATURES.md 3.3). An emoji is an image attachment (no channel, no message) plus a row naming it in a guild.
// Shares storage with uploads.js by importing it as a plain module, so load order between the two does not matter.
import fs from 'node:fs';
import path from 'node:path';
import { init, uploadsDir, readMultipart, sniff, EXT, attachmentUrl, commitFiles, rmQuiet } from './uploads.js';

const MAX_EMOJI_BYTES = 256 * 1024;
const MAX_PER_GUILD = 50;
const NAME_RE = /^[a-z0-9_]{2,32}$/;

export function setup(api) {
  init(api);
  const { db, hooks, helpers, HttpError } = api;
  const dir = uploadsDir(api.dataDir);

  const toEmoji = (r) => ({ id: r.id, guild_id: r.guild_id, name: r.name, url: attachmentUrl(r.attachment_id, r.filename) });
  const listQ = db.prepare(`SELECT e.id, e.guild_id, e.name, e.attachment_id, a.filename FROM emojis e
    JOIN attachments a ON a.id = e.attachment_id WHERE e.guild_id = ? ORDER BY e.name`);
  const list = (guildId) => listQ.all(guildId).map(toEmoji);
  const changed = (guildId) => helpers.dispatch('GUILD_EMOJIS_UPDATE', { guild_id: guildId, emojis: list(guildId) }, { guild_id: guildId });

  hooks.guildExtras.push((guild) => ({ emojis: list(guild.id) }));

  hooks.routes.push({
    method: 'GET', pattern: '/api/guilds/:id/emojis', opts: {},
    handler: ({ user, params }) => [200, list(helpers.guildFor(user, params.id).id)],
  });

  const count = db.prepare('SELECT COUNT(*) AS n FROM emojis WHERE guild_id = ?');
  const taken = db.prepare('SELECT 1 FROM emojis WHERE guild_id = ? AND name = ?');
  const insertAtt = db.prepare(`INSERT INTO attachments (id, uploader_id, channel_id, message_id, filename, content_type, size, created_at, position)
    VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, 0)`);
  const insertEmoji = db.prepare('INSERT INTO emojis (id, guild_id, name, attachment_id, creator_id) VALUES (?, ?, ?, ?, ?)');
  const badImage = () => new HttpError(400, 'invalid_image', 'Emoji must be a png, gif, webp or jpeg image of at most 256 KB.', { connection: 'close' });

  hooks.routes.push({
    method: 'POST', pattern: '/api/guilds/:id/emojis', opts: { raw: true },
    async handler({ req, user, params }) {
      const guild = helpers.guildFor(user, params.id);
      helpers.requirePerm(user.id, guild, 'manage_emojis');
      fs.mkdirSync(dir, { recursive: true });
      const { fields, files } = await readMultipart(req, {
        HttpError, dir, maxFile: MAX_EMOJI_BYTES, maxTotal: MAX_EMOJI_BYTES + 16 * 1024, maxFiles: 1, tooBig: badImage,
      });
      const discard = () => { for (const f of files) rmQuiet(f.tmp); };
      try {
        const name = fields.name;
        if (typeof name !== 'string' || !NAME_RE.test(name)) throw new HttpError(400, 'invalid_name', 'Name must be 2 to 32 characters of a-z, 0-9 and _.');
        const file = files[0];
        const type = file ? sniff(file.head) : null;
        if (!file || !EXT[type] || file.size === 0) throw badImage();
        if (count.get(guild.id).n >= MAX_PER_GUILD) throw new HttpError(400, 'limit_reached', `A space can have at most ${MAX_PER_GUILD} emoji.`);
        if (taken.get(guild.id, name)) throw new HttpError(409, 'name_taken', 'That emoji name is already used.');
        const filename = `${name}.${EXT[type]}`;
        const emojiId = api.newId();
        commitFiles(dir, [file]);
        try {
          db.exec('BEGIN');
          insertAtt.run(file.id, user.id, filename, type, file.size, new Date().toISOString());
          insertEmoji.run(emojiId, guild.id, name, file.id, user.id);
          db.exec('COMMIT');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch { /* nothing open */ }
          rmQuiet(path.join(dir, file.id));
          throw err;
        }
        changed(guild.id);
        return [201, { id: emojiId, guild_id: guild.id, name, url: attachmentUrl(file.id, filename) }];
      } catch (err) {
        discard();
        throw err;
      }
    },
  });

  const find = db.prepare('SELECT attachment_id FROM emojis WHERE id = ? AND guild_id = ?');
  const removeAtt = db.prepare('DELETE FROM attachments WHERE id = ?'); // cascades to the emoji row
  hooks.routes.push({
    method: 'DELETE', pattern: '/api/guilds/:id/emojis/:eid', opts: { noBody: true },
    handler({ user, params }) {
      const guild = helpers.guildFor(user, params.id);
      helpers.requirePerm(user.id, guild, 'manage_emojis');
      const row = find.get(params.eid, guild.id);
      if (!row) throw new HttpError(404, 'not_found', 'Not found.');
      removeAtt.run(row.attachment_id);
      rmQuiet(path.join(dir, row.attachment_id));
      changed(guild.id);
      return [204];
    },
  });
}
