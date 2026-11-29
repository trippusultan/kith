// Two-factor authentication (FEATURES.md 3.16.10 and 3.16.13): TOTP (RFC 6238, HMAC-SHA1) plus single-use backup codes.
import { createHmac, createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { verifyPassword } from '../auth.js';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_MS = 30000;
const WINDOW_MS = 5 * 60 * 1000;
const MAX_WRONG = 5;
const PENDING_MS = 10 * 60 * 1000;
const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function base32Encode(buf) {
  let bits = 0; let value = 0; let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text) {
  let bits = 0; let value = 0; const out = [];
  for (const ch of String(text).toUpperCase().replace(/=+$/, '')) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error('not base32');
    value = (value << 5) | v; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

/** The six digit code of one 30 second step. */
export function hotp(key, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', key).update(msg).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0');
}

/**
 * The newest step in previous/current/next that matches `code` and is strictly newer than lastStep, else null.
 * Every candidate is compared (no early exit) and each comparison is constant time.
 */
export function matchStep(secret, code, lastStep, nowMs = Date.now()) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return null;
  const key = base32Decode(secret);
  const now = Math.floor(nowMs / STEP_MS);
  const given = Buffer.from(code);
  let best = null;
  for (const s of [now - 1, now, now + 1]) {
    const same = timingSafeEqual(Buffer.from(hotp(key, s)), given);
    if (same && s > lastStep && (best === null || s > best)) best = s;
  }
  return best;
}

const normBackup = (code) => (typeof code === 'string' && code.length <= 20 ? code.trim().toLowerCase().replace(/-/g, '') : '');
const backupHash = (userId, norm) => createHash('sha256').update(`${userId}:${norm}`).digest('hex');
const newBackupCode = () => {
  let s = '';
  for (let i = 0; i < 8; i++) s += ALNUM[randomInt(ALNUM.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
};

export function setup(api) {
  const { db, hooks, HttpError } = api;
  db.exec(`CREATE TABLE IF NOT EXISTS mfa (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    secret TEXT NOT NULL, enabled_at TEXT NOT NULL, last_step INTEGER NOT NULL DEFAULT 0)`);
  db.exec(`CREATE TABLE IF NOT EXISTS mfa_backup_codes (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL, used_at TEXT)`);
  db.exec('CREATE INDEX IF NOT EXISTS mfa_backup_codes_user ON mfa_backup_codes(user_id)');

  const q = {
    row: db.prepare('SELECT secret, last_step FROM mfa WHERE user_id = ?'),
    pw: db.prepare('SELECT password_hash FROM users WHERE id = ?'),
    left: db.prepare('SELECT COUNT(*) AS n FROM mfa_backup_codes WHERE user_id = ? AND used_at IS NULL'),
    unused: db.prepare('SELECT rowid AS id, code_hash FROM mfa_backup_codes WHERE user_id = ? AND used_at IS NULL'),
    spend: db.prepare('UPDATE mfa_backup_codes SET used_at = ? WHERE rowid = ? AND used_at IS NULL'),
    step: db.prepare('UPDATE mfa SET last_step = ? WHERE user_id = ? AND last_step < ?'),
    insert: db.prepare('INSERT INTO mfa (user_id, secret, enabled_at, last_step) VALUES (?, ?, ?, ?)'),
    addCode: db.prepare('INSERT INTO mfa_backup_codes (user_id, code_hash) VALUES (?, ?)'),
    clearCodes: db.prepare('DELETE FROM mfa_backup_codes WHERE user_id = ?'),
    drop: db.prepare('DELETE FROM mfa WHERE user_id = ?'),
  };

  const tx = (fn) => {
    db.exec('BEGIN');
    try { const out = fn(); db.exec('COMMIT'); return out; } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* nothing open */ }
      throw err;
    }
  };

  // ---- wrong-code limiter: 5 per 5 minutes per user, shared by login and every route ----
  const wrong = new Map(); // user id -> [ms of each wrong attempt]
  const recent = (userId) => {
    const cut = Date.now() - WINDOW_MS;
    const list = (wrong.get(userId) || []).filter((t) => t > cut);
    if (list.length) wrong.set(userId, list); else wrong.delete(userId);
    return list;
  };
  const gate = (userId) => {
    const list = recent(userId);
    if (list.length >= MAX_WRONG) {
      const secs = Math.max(1, Math.ceil((list[0] + WINDOW_MS - Date.now()) / 1000));
      throw new HttpError(429, 'rate_limited', 'Too many wrong codes. Try again later.', { 'retry-after': String(secs) });
    }
  };
  const strike = (userId) => { wrong.set(userId, [...recent(userId), Date.now()]); };

  // ---- pending setups, in memory ----
  const pending = new Map(); // user id -> { secret, expires }
  const pendingFor = (userId) => {
    const p = pending.get(userId);
    if (p && p.expires > Date.now()) return p;
    pending.delete(userId);
    return null;
  };
  const sweep = setInterval(() => {
    for (const id of [...pending.keys()]) pendingFor(id);
    for (const id of [...wrong.keys()]) recent(id);
  }, 60000);
  sweep.unref();

  // Fully synchronous from the read of last_step to its update, so two concurrent requests cannot spend one code twice.
  function accept(userId, row, code) {
    if (typeof code === 'string' && /^\d{6}$/.test(code.trim())) {
      const step = matchStep(row.secret, code.trim(), row.last_step);
      if (step === null) return false;
      return q.step.run(step, userId, step).changes === 1;
    }
    const norm = normBackup(code);
    if (!/^[a-z0-9]{8}$/.test(norm)) return false;
    const want = Buffer.from(backupHash(userId, norm), 'hex');
    let hit = null;
    for (const c of q.unused.all(userId)) {
      if (timingSafeEqual(Buffer.from(c.code_hash, 'hex'), want)) hit = c.id;
    }
    return hit !== null && q.spend.run(new Date().toISOString(), hit).changes === 1;
  }

  // true when `code` (TOTP or backup) was valid and is now spent; counts a miss against the limiter.
  function consume(userId, code) {
    gate(userId);
    const row = q.row.get(userId);
    if (row && accept(userId, row, code)) return true;
    strike(userId);
    return false;
  }
  const badCode = () => new HttpError(400, 'invalid_code', 'That code is not valid.');

  const freshBackupCodes = (userId) => {
    const codes = new Set();
    while (codes.size < 10) codes.add(newBackupCode());
    q.clearCodes.run(userId);
    for (const c of codes) q.addCode.run(userId, backupHash(userId, normBackup(c)));
    return [...codes];
  };

  // ---- login ----
  hooks.loginChecks.push(async ({ user, body }) => {
    const row = q.row.get(user.id);
    if (!row) return; // a stray code is ignored while MFA is off
    const code = body?.code;
    if (code === undefined || code === null) throw new HttpError(401, 'mfa_required', 'Enter the code from your authenticator app.');
    if (!consume(user.id, code)) throw new HttpError(401, 'invalid_code', 'That code is not valid.');
  });

  // ---- routes ----
  hooks.routes.push({
    method: 'GET', pattern: '/api/users/@me/mfa', opts: {},
    handler: ({ user }) => (q.row.get(user.id)
      ? [200, { enabled: true, backup_codes_left: q.left.get(user.id).n }]
      : [200, { enabled: false, backup_codes_left: 0 }]),
  });

  hooks.routes.push({
    method: 'POST', pattern: '/api/users/@me/mfa/totp', opts: {},
    async handler({ user, body }) {
      const row = q.pw.get(user.id);
      const given = body.password;
      if (!row || typeof given !== 'string' || given.length > 128 || !(await verifyPassword(given, row.password_hash))) {
        throw new HttpError(401, 'invalid_credentials', 'Your password is wrong.');
      }
      if (q.row.get(user.id)) throw new HttpError(400, 'already_enabled', 'Two-factor authentication is already on.');
      const secret = base32Encode(randomBytes(20));
      pending.set(user.id, { secret, expires: Date.now() + PENDING_MS });
      return [200, { secret, otpauth_url: `otpauth://totp/Kith:${user.username}?secret=${secret}&issuer=Kith` }];
    },
  });

  hooks.routes.push({
    method: 'POST', pattern: '/api/users/@me/mfa/totp/enable', opts: {},
    handler({ user, body }) {
      gate(user.id);
      const p = pendingFor(user.id);
      if (!p) throw new HttpError(400, 'no_pending_setup', 'Start the setup first.');
      const step = matchStep(p.secret, typeof body.code === 'string' ? body.code.trim() : body.code, 0);
      if (step === null) { strike(user.id); throw badCode(); }
      let codes;
      try {
        codes = tx(() => {
          q.insert.run(user.id, p.secret, new Date().toISOString(), step);
          return freshBackupCodes(user.id);
        });
      } catch (err) {
        if (/UNIQUE|constraint/i.test(String(err?.message))) throw new HttpError(400, 'already_enabled', 'Two-factor authentication is already on.');
        throw err;
      }
      pending.delete(user.id);
      return [200, { backup_codes: codes }];
    },
  });

  hooks.routes.push({
    method: 'DELETE', pattern: '/api/users/@me/mfa/totp', opts: {},
    handler({ user, body }) {
      if (!consume(user.id, body.code)) throw badCode();
      tx(() => { q.clearCodes.run(user.id); q.drop.run(user.id); });
      pending.delete(user.id);
      return [204];
    },
  });

  hooks.routes.push({
    method: 'POST', pattern: '/api/users/@me/mfa/backup-codes', opts: {},
    handler({ user, body }) {
      if (!consume(user.id, body.code)) throw badCode();
      return [200, { backup_codes: tx(() => freshBackupCodes(user.id)) }];
    },
  });
}
