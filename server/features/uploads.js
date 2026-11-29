// Attachments (FEATURES.md 3.3). Also holds the code the emoji feature shares: it imports this file as a plain module,
// so emoji.js works whatever order the two are set up in (`init` is idempotent per app).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';

const MB = 1048576;
export const MAX_FILE = 67 * MB;
export const MAX_FILES = 4;
export const CHUNK = 16 * MB; // a piece of a chunked upload, well under the 32 MiB a request may carry through instabox
export const MAX_BODY = MAX_FILES * MAX_FILE + MB; // every file at the cap, plus the multipart framing
const ID_RE = /^[0-9a-f]{32}$/;
export const QUOTA_BYTES = 500 * MB; // per uploader, stored attachment bytes
const PENDING_TTL_MS = 3600 * 1000;
const PART_TTL_MS = 3600 * 1000;

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY, uploader_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id TEXT REFERENCES channels(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
  filename TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS attachments_message ON attachments(message_id);
CREATE INDEX IF NOT EXISTS attachments_channel ON attachments(channel_id);
CREATE TABLE IF NOT EXISTS emojis (
  id TEXT PRIMARY KEY, guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  name TEXT NOT NULL, attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  creator_id TEXT NOT NULL, UNIQUE(guild_id, name));`;

// ---- small pure helpers (unit-tested) ----

export const newFileId = () => crypto.randomBytes(16).toString('hex');

/** Decides the type from the first bytes only; never from the client's claim. */
export function sniff(b) {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && (b.toString('latin1', 0, 6) === 'GIF87a' || b.toString('latin1', 0, 6) === 'GIF89a')) return 'image/gif';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return 'application/octet-stream';
}
export const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

/** Removes path separators, control and bidi-override characters; at most 128 UTF-16 units, extension kept. */
export function sanitizeFilename(raw) {
  let s = String(raw ?? '').replace(/[\\/\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (s.length > 128) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : '';
    let stem = s.slice(0, 128 - ext.length);
    if (/[\ud800-\udbff]$/.test(stem)) stem = stem.slice(0, -1); // never split a surrogate pair
    s = stem + ext;
  }
  return s || 'file';
}

export const attachmentUrl = (id, filename) => `/api/attachments/${id}/${encodeURIComponent(filename)}`;
export const present = (row) => ({ id: row.id, filename: row.filename, content_type: row.content_type, size: row.size, url: attachmentUrl(row.id, row.filename) });

function parseDisposition(value) {
  const out = { name: null, filename: undefined };
  const n = /(?:^|;)\s*name="([^"]*)"/i.exec(value);
  if (n) out.name = n[1];
  const star = /;\s*filename\*\s*=\s*[^']*'[^']*'([^;]*)/i.exec(value);
  const plain = /;\s*filename\s*=\s*"([^"]*)"/i.exec(value) || /;\s*filename\s*=\s*([^;\s]+)/i.exec(value);
  if (star) { try { out.filename = decodeURIComponent(star[1].trim()); } catch { /* fall back to the plain one */ } }
  if (out.filename === undefined && plain) out.filename = plain[1].replace(/%22/g, '"').replace(/%0A/gi, '\n').replace(/%0D/gi, '\r');
  return out;
}

export function boundaryOf(contentType) {
  const m = /^multipart\/form-data\s*;(?:.*;)?\s*boundary=(?:"([^"]{1,70})"|([^\s;"]{1,70}))/i.exec(contentType || '');
  return m ? (m[1] ?? m[2]) : null;
}

/**
 * Streaming multipart/form-data parser over Buffers. File parts named "file" go to `<dir>/<id>.part` as they arrive
 * (per-file and total caps enforced while streaming); other parts without a filename are collected as small text fields.
 * Resolves { fields, files: [{ id, filename, size, head, tmp }] }; on any failure the temp files are removed and it rejects.
 * Whatever is left of the body is drained so the error response can still be read by the client.
 */
export function readMultipart(req, { HttpError, dir, maxFile, maxTotal, maxFiles, tooBig, drainMax = 2 * maxTotal }) {
  const bad = (msg = 'Malformed multipart body.') => new HttpError(400, 'invalid_request', msg, { connection: 'close' });
  return new Promise((resolve, reject) => {
    const boundary = boundaryOf(req.headers['content-type']);
    if (!boundary) return reject(new HttpError(400, 'invalid_request', 'Expected multipart/form-data with a boundary.', { connection: 'close' }));
    const declared = Number(req.headers['content-length']);
    const delim = Buffer.from('\r\n--' + boundary);
    const fields = {}; const files = []; const closing = [];
    let buf = Buffer.from('\r\n'); // lets the first delimiter match without a leading CRLF
    let state = 'preamble'; // preamble | tail | headers | body | done
    let part = null; let total = 0; let settled = false; let nFields = 0;

    const cleanup = () => Promise.all(files.map((f) => new Promise((r) => {
      const rm = () => fs.rm(f.tmp, { force: true }, () => r());
      f.ws.destroy();
      if (f.ws.closed) rm(); else f.ws.once('close', rm);
    })));
    // Stops parsing, drops the temp files, then drains what is left of the body (bounded) before rejecting,
    // so the client has finished writing and can read the error response instead of hitting a reset.
    function fail(err) {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      const cleaned = cleanup();
      let drained = 0; let done = false;
      const finish = () => { if (done) return; done = true; clearTimeout(timer); req.off('data', onDrain); cleaned.then(() => reject(err)); };
      const onDrain = (c) => { drained += c.length; if (drained > drainMax) finish(); };
      const timer = setTimeout(finish, 15000);
      timer.unref();
      if (req.complete || req.destroyed) return finish();
      req.on('data', onDrain);
      req.once('end', finish); req.once('close', finish); req.resume();
    }
    if (declared > maxTotal) return fail(tooBig());

    const openPart = (headerBlock) => {
      const h = {};
      for (const line of headerBlock.toString('utf8').split('\r\n')) {
        const i = line.indexOf(':');
        if (i > 0) h[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      const d = parseDisposition(h['content-disposition'] || '');
      if (d.filename !== undefined) {
        if (d.name !== 'file') { part = { kind: 'skip' }; return; }
        if (files.length >= maxFiles) throw new HttpError(400, 'too_many_files', `At most ${maxFiles} files per upload.`, { connection: 'close' });
        const id = newFileId();
        const tmp = path.join(dir, id + '.part');
        const ws = fs.createWriteStream(tmp, { flags: 'wx' });
        ws.on('error', (e) => fail(e));
        const f = { id, tmp, ws, filename: d.filename, size: 0, head: Buffer.alloc(0) };
        files.push(f);
        part = { kind: 'file', f };
      } else if (d.name !== null) {
        if (++nFields > 16) throw bad('Too many fields.');
        part = { kind: 'field', name: d.name, chunks: [], size: 0 };
      } else part = { kind: 'skip' };
    };
    const writePart = (chunk) => {
      if (!chunk.length || !part || part.kind === 'skip') return;
      if (part.kind === 'field') {
        part.size += chunk.length;
        if (part.size > 4096) throw bad('A field is too long.');
        part.chunks.push(chunk);
        return;
      }
      const f = part.f;
      f.size += chunk.length;
      if (f.size > maxFile) throw tooBig();
      if (f.head.length < 16) f.head = Buffer.concat([f.head, chunk]).subarray(0, 16);
      if (!f.ws.write(chunk)) { req.pause(); f.ws.once('drain', () => req.resume()); }
    };
    const endPart = () => {
      if (part?.kind === 'field') fields[part.name] = Buffer.concat(part.chunks).toString('utf8');
      else if (part?.kind === 'file') {
        const ws = part.f.ws;
        closing.push(new Promise((r) => ws.once('close', r)));
        ws.end();
        // writePart may have paused the request until this stream drains, but an ended stream never emits 'drain':
        // without this a body that arrived in one read (about 16 to 64 KB) stayed paused and the upload never finished.
        req.resume();
      }
      part = null;
    };
    const pump = () => {
      for (;;) {
        if (state === 'preamble') {
          const i = buf.indexOf(delim);
          if (i < 0) { buf = buf.subarray(Math.max(0, buf.length - delim.length + 1)); return; }
          buf = buf.subarray(i + delim.length); state = 'tail';
        } else if (state === 'tail') {
          if (buf.length < 2) return;
          const two = buf.toString('latin1', 0, 2);
          if (two === '--') { state = 'done'; buf = Buffer.alloc(0); return; }
          if (two !== '\r\n') throw bad();
          buf = buf.subarray(2); state = 'headers';
        } else if (state === 'headers') {
          const i = buf.indexOf('\r\n\r\n');
          if (i < 0) { if (buf.length > 8192) throw bad('Part headers are too long.'); return; }
          openPart(buf.subarray(0, i)); buf = buf.subarray(i + 4); state = 'body';
        } else if (state === 'body') {
          const i = buf.indexOf(delim);
          if (i >= 0) { writePart(buf.subarray(0, i)); endPart(); buf = buf.subarray(i + delim.length); state = 'tail'; } else {
            const keep = delim.length - 1;
            if (buf.length > keep) { writePart(buf.subarray(0, buf.length - keep)); buf = buf.subarray(buf.length - keep); }
            return;
          }
        } else return;
      }
    };
    function onData(chunk) {
      if (settled) return;
      try {
        total += chunk.length;
        if (total > maxTotal) throw tooBig();
        if (state === 'done') return; // epilogue
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        pump();
      } catch (err) { fail(err); }
    }
    req.on('data', onData);
    req.on('end', async () => {
      if (settled) return;
      if (state !== 'done') return fail(bad());
      await Promise.all(closing);
      if (settled) return;
      settled = true;
      resolve({ fields, files: files.map(({ ws, ...f }) => f) });
    });
    req.on('close', () => { if (!req.complete) fail(bad('The upload was interrupted.')); });
    req.on('error', () => fail(bad('The upload could not be read.')));
  });
}

// ---- storage ----

export const uploadsDir = (dataDir) => path.join(dataDir, 'uploads');
export const rmQuiet = (file) => fs.rm(file, { force: true }, () => {});

/** Removes expired pending rows, rows of deleted emoji, and every file in the directory without a row. */
export function sweep(db, dir) {
  try {
    const cutoff = new Date(Date.now() - PENDING_TTL_MS).toISOString();
    db.prepare('DELETE FROM attachments WHERE message_id IS NULL AND channel_id IS NOT NULL AND created_at < ?').run(cutoff);
    db.prepare('DELETE FROM attachments WHERE channel_id IS NULL AND id NOT IN (SELECT attachment_id FROM emojis)').run();
    // loads every id; use a per-directory index if attachments reach the millions
    const known = new Set(db.prepare('SELECT id FROM attachments').all().map((r) => r.id));
    for (const name of fs.readdirSync(dir)) {
      if (known.has(name)) continue;
      const file = path.join(dir, name);
      if (name.endsWith('.part')) { // an upload may be in flight
        try { if (Date.now() - fs.statSync(file).mtimeMs < PART_TTL_MS) continue; } catch { continue; }
      }
      rmQuiet(file);
    }
  } catch (err) {
    if (!/not open|closed|no such file/i.test(String(err && err.message))) console.error('parley uploads sweep:', err && err.message);
  }
}

/** Moves finished temp files into place (same tick as the row insert, so a sweep never sees one without the other). */
export function commitFiles(dir, files) {
  const done = [];
  try {
    for (const f of files) { fs.renameSync(f.tmp, path.join(dir, f.id)); done.push(f); }
  } catch (err) {
    for (const f of done) rmQuiet(path.join(dir, f.id));
    for (const f of files) rmQuiet(f.tmp);
    throw err;
  }
}

const installed = new WeakSet();

/** Shared setup, run once per app by either feature: tables, directory, sweeping, public download route. */
export function init(api) {
  if (installed.has(api.hooks)) return;
  installed.add(api.hooks);
  const { db, hooks, HttpError } = api;
  db.exec(SCHEMA);
  const dir = uploadsDir(api.dataDir);
  fs.mkdirSync(dir, { recursive: true });
  sweep(db, dir);

  let pending = null;
  const later = () => { if (!pending) { pending = setTimeout(() => { pending = null; sweep(db, dir); }, 50); pending.unref(); } };
  api.bus.on('dispatch', (e) => {
    if (e && (e.t === 'MESSAGE_DELETE' || e.t === 'MESSAGE_DELETE_BULK' || e.t === 'CHANNEL_DELETE' || e.t === 'GUILD_DELETE')) later();
  });
  setInterval(() => sweep(db, dir), 600000).unref(); // pending rows expire after an hour, so sweep often

  const find = db.prepare('SELECT filename, content_type FROM attachments WHERE id = ?');
  hooks.routes.push({
    method: 'GET', pattern: '/api/attachments/:id/:filename', opts: { public: true, raw: true },
    async handler({ res, params }) {
      const row = ID_RE.test(params.id) ? find.get(params.id) : null;
      if (!row) throw new HttpError(404, 'not_found', 'Not found.');
      const file = path.join(dir, params.id);
      let size;
      try { size = (await fs.promises.stat(file)).size; } catch { throw new HttpError(404, 'not_found', 'Not found.'); }
      const image = row.content_type !== 'application/octet-stream';
      const ascii = row.filename.replace(/[^\x20-\x7e]|["\\%]/g, '_');
      const star = encodeURIComponent(row.filename).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
      res.writeHead(200, {
        'content-type': row.content_type, 'content-length': size,
        'content-disposition': image ? 'inline' : `attachment; filename="${ascii}"; filename*=UTF-8''${star}`,
        'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'public, max-age=31536000, immutable',
      });
      try { await pipeline(fs.createReadStream(file), res); } catch { res.destroy(); }
    },
  });
}

// ---- the feature ----

export function setup(api) {
  init(api);
  const { db, hooks, helpers, HttpError } = api;
  const dir = uploadsDir(api.dataDir);
  const tooBig = () => new HttpError(413, 'payload_too_large', 'File or upload is too large.', { connection: 'close' });
  const baseQuota = Number(api.config?.quotaBytes) > 0 ? Number(api.config.quotaBytes) : QUOTA_BYTES;
  // per-user limits: a feature (hearth) may raise them through hooks.limits
  const quotaOf = (user) => helpers.limitFor(user, 'uploadQuota', baseQuota);
  const maxFileOf = (user) => helpers.limitFor(user, 'uploadBytes', MAX_FILE);
  const stored = db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM attachments WHERE uploader_id = ?');
  const quotaFull = (opts) => new HttpError(413, 'quota_exceeded', 'You have used up your attachment storage. Delete some messages with files first.', opts);
  const invalid = () => new HttpError(400, 'invalid_attachments', 'Attachments must be up to 4 of your own unused uploads in this channel.');

  const insert = db.prepare(`INSERT INTO attachments (id, uploader_id, channel_id, message_id, filename, content_type, size, created_at, position)
    VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 0)`);
  hooks.routes.push({
    method: 'POST', pattern: '/api/channels/:id/attachments', opts: { raw: true },
    async handler({ req, user, params }) {
      const { channel } = helpers.channelFor(user, params.id);
      if (channel.type === 'voice') throw new HttpError(400, 'not_text_channel', 'Voice channels have no text messages.');
      fs.mkdirSync(dir, { recursive: true });
      // what is left of the quota caps the body (64 KB of slack for the multipart framing), so a body that cannot fit is
      // refused before it is written; readMultipart drains it first, so the browser sees the 413 and not a reset
      const quota = quotaOf(user);
      const room = quota - stored.get(user.id).n + 65536;
      const maxTotal = Math.min(MAX_BODY, room);
      const over = maxTotal < MAX_BODY ? () => quotaFull({ connection: 'close' }) : tooBig;
      const { files } = await readMultipart(req, { HttpError, dir, maxFile: MAX_FILE, maxTotal, maxFiles: MAX_FILES, tooBig: over, drainMax: 2 * MAX_BODY });
      if (!files.length) throw new HttpError(400, 'invalid_request', 'Send one to four "file" parts.');
      // Checked in the same tick as the insert below, so two parallel uploads cannot both slip under the quota.
      if (stored.get(user.id).n + files.reduce((n, f) => n + f.size, 0) > quota) {
        for (const f of files) rmQuiet(f.tmp);
        throw quotaFull();
      }
      const now = new Date().toISOString();
      const rows = files.map((f) => ({ id: f.id, filename: sanitizeFilename(f.filename), content_type: sniff(f.head), size: f.size }));
      commitFiles(dir, files);
      try {
        db.exec('BEGIN');
        for (const r of rows) insert.run(r.id, user.id, channel.id, r.filename, r.content_type, r.size, now);
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* nothing open */ }
        for (const r of rows) rmQuiet(path.join(dir, r.id));
        throw err;
      }
      return [201, rows.map(present)];
    },
  });

  // ---- chunked uploads: a file too big for one request goes up in CHUNK pieces (hosts' proxies cap a request; instabox at
  // 32 MiB). Begin with its name and size, PUT the pieces in order, and the last one turns it into an attachment.
  const inflight = new Map(); // upload id -> { user, channel, filename, size, got, head, busy, at }
  const gone = (id, u) => { inflight.delete(id); rmQuiet(path.join(dir, id + '.part')); return u; };
  const prune = () => { for (const [id, u] of inflight) if (Date.now() - u.at > PART_TTL_MS && !u.busy) gone(id); };
  setInterval(prune, 600000).unref();
  // Reads and drops what is left of a refused body (bounded), so the browser sees the error and not a reset.
  const refuse = (req, err) => new Promise((resolve, reject) => {
    if (req.complete || req.destroyed) return reject(err);
    let n = 0; let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); reject(err); };
    const timer = setTimeout(finish, 15000); timer.unref();
    req.on('data', (c) => { n += c.length; if (n > 2 * CHUNK) finish(); });
    req.once('end', finish); req.once('close', finish); req.resume();
  });

  hooks.routes.push({
    method: 'POST', pattern: '/api/channels/:id/attachments/chunked',
    async handler({ user, params, body }) {
      const { channel } = helpers.channelFor(user, params.id);
      if (channel.type === 'voice') throw new HttpError(400, 'not_text_channel', 'Voice channels have no text messages.');
      const size = body?.size;
      if (!Number.isSafeInteger(size) || size < 1 || typeof body?.filename !== 'string') throw new HttpError(400, 'invalid_request', '"filename" and a whole-number "size" are required.');
      if (size > maxFileOf(user)) throw tooBig();
      const quota = quotaOf(user);
      prune();
      const mine = [...inflight.values()].filter((u) => u.user === user.id);
      if (mine.length >= 2 * MAX_FILES) throw new HttpError(429, 'too_many_uploads', 'Finish or wait out your other uploads first.');
      // storage already promised to this user's unfinished uploads counts against the quota too
      if (stored.get(user.id).n + mine.reduce((n, u) => n + u.size, 0) + size > quota) throw quotaFull();
      fs.mkdirSync(dir, { recursive: true });
      const id = newFileId();
      fs.writeFileSync(path.join(dir, id + '.part'), '');
      inflight.set(id, { user: user.id, channel: channel.id, filename: sanitizeFilename(body.filename), size, got: 0, head: null, busy: false, at: Date.now() });
      return [201, { upload_id: id, chunk_bytes: CHUNK }];
    },
  });

  hooks.routes.push({
    method: 'PUT', pattern: '/api/attachments/chunked/:id', opts: { raw: true },
    async handler({ req, user, params, query }) {
      const u = ID_RE.test(params.id) ? inflight.get(params.id) : null;
      if (!u || u.user !== user.id) return refuse(req, new HttpError(404, 'not_found', 'No such upload.'));
      const offset = Number(query.get('offset'));
      const len = Number(req.headers['content-length']);
      // before the size check: while a piece is being written the file is longer than `got`
      if (u.busy || offset !== u.got) {
        const err = new HttpError(409, 'chunk_out_of_order', `Send the piece starting at byte ${u.got}.`);
        err.extra = { received: u.got }; // a client whose last reply was lost carries on from here
        return refuse(req, err);
      }
      const tmp = path.join(dir, params.id + '.part');
      let onDisk = -1;
      try { onDisk = fs.statSync(tmp).size; } catch { /* swept */ }
      if (onDisk !== u.got) { gone(params.id); return refuse(req, new HttpError(410, 'upload_expired', 'This upload expired. Start it again.')); }
      if (!Number.isSafeInteger(len) || len < 1 || len > CHUNK || u.got + len > u.size) return refuse(req, tooBig());
      u.busy = true;
      let n = 0;
      try {
        await pipeline(req, async function* count(src) {
          for await (const c of src) {
            n += c.length;
            if (n > len) throw tooBig();
            if (u.got === 0 && (u.head?.length ?? 0) < 16) u.head = Buffer.from(Buffer.concat([u.head ?? Buffer.alloc(0), c.subarray(0, 16)]).subarray(0, 16));
            yield c;
          }
        }, fs.createWriteStream(tmp, { flags: 'a' }));
        if (n !== len) throw new HttpError(400, 'invalid_request', 'The piece ended early.');
      } catch (err) {
        try { fs.truncateSync(tmp, u.got); } catch { /* swept */ } // drop the partial piece; the same piece can be sent again
        if (u.got === 0) u.head = null;
        u.busy = false;
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, 'invalid_request', 'The piece did not arrive whole.');
      }
      u.got += n; u.at = Date.now(); u.busy = false;
      if (u.got < u.size) return [200, { received: u.got }];

      // the last piece: the file becomes a pending attachment, as a multipart upload would
      inflight.delete(params.id);
      if (stored.get(user.id).n + u.size > quotaOf(user)) { rmQuiet(tmp); throw quotaFull(); }
      const row = { id: params.id, filename: u.filename, content_type: sniff(u.head ?? Buffer.alloc(0)), size: u.size };
      commitFiles(dir, [{ id: row.id, tmp }]);
      try { insert.run(row.id, user.id, u.channel, row.filename, row.content_type, row.size, new Date().toISOString()); } catch (err) { rmQuiet(path.join(dir, row.id)); throw err; }
      return [201, present(row)];
    },
  });

  const lookup = db.prepare('SELECT uploader_id, channel_id, message_id FROM attachments WHERE id = ?');
  const idsOf = (body) => {
    const v = body.attachment_ids;
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.length > MAX_FILES) throw invalid();
    const seen = new Set();
    for (const id of v) {
      if (typeof id !== 'string' || !ID_RE.test(id) || seen.has(id)) throw invalid();
      seen.add(id);
    }
    return v;
  };
  hooks.validateMessage.push(({ user, channel, body, draft }) => {
    const ids = idsOf(body);
    for (const id of ids) {
      const row = lookup.get(id);
      if (!row || row.uploader_id !== user.id || row.channel_id !== channel.id || row.message_id !== null) throw invalid();
    }
    if (ids.length) draft.allowEmpty = true;
  });
  const claim = db.prepare('UPDATE attachments SET message_id = ?, position = ? WHERE id = ? AND message_id IS NULL');
  hooks.afterMessageCreate.push(({ message, body }) => {
    idsOf(body).forEach((id, i) => claim.run(message.id, i, id));
  });

  hooks.decorateMessages.push((messages) => {
    const by = new Map();
    for (const m of messages) { m.attachments = []; by.set(m.id, m.attachments); }
    const ids = [...by.keys()];
    for (let i = 0; i < ids.length; i += 400) {
      const slice = ids.slice(i, i + 400);
      const rows = db.prepare(`SELECT id, message_id, filename, content_type, size FROM attachments
        WHERE message_id IN (${slice.map(() => '?').join(',')}) ORDER BY position, id`).all(...slice);
      for (const r of rows) by.get(r.message_id)?.push(present(r));
    }
  });
}
