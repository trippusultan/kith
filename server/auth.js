import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError } from './rest.js';

const scryptAsync = promisify(scrypt);
const KEYLEN = 64;
const USERNAME_RE = /^[A-Za-z0-9_.]{2,32}$/;

// Stored form: "<salt hex>:<hash hex>".
async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, KEYLEN);
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}

export async function verifyPassword(password, stored) {
  const [saltHex, hashHex] = String(stored).split(':');
  const expected = Buffer.from(hashHex ?? '', 'hex');
  if (!saltHex || expected.length !== KEYLEN) return false;
  const key = await scryptAsync(password, Buffer.from(saltHex, 'hex'), KEYLEN);
  return timingSafeEqual(key, expected);
}

export function createAuth(store) {
  // Checked against when the username is unknown, so both paths cost one scrypt.
  const dummy = hashPassword('parley-dummy-password');

  return {
    async register(username, password) {
      if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
        throw new HttpError(400, 'invalid_username', 'Username must be 2 to 32 characters: letters, digits, "_" or ".".');
      }
      if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
        throw new HttpError(400, 'invalid_password', 'Password must be 8 to 128 characters.');
      }
      let user;
      try {
        user = store.createUser({ username, passwordHash: await hashPassword(password) });
      } catch (err) {
        if (err.code === 'USERNAME_TAKEN') throw new HttpError(409, 'username_taken', 'That username is already taken.');
        throw err;
      }
      return { token: store.createSession(user.id), user };
    },

    // check(user) runs after the password matched and before a session is made (2FA and similar); it may throw.
    async login(username, password, check) {
      const bad = new HttpError(401, 'invalid_credentials', 'Wrong username or password.');
      if (typeof username !== 'string' || typeof password !== 'string' || password.length > 128) throw bad;
      const row = store.getUserByUsername(username);
      const ok = await verifyPassword(password, row ? row.password_hash : await dummy);
      if (!row || !ok) throw bad;
      if (check) await check({ id: row.id, username: row.username });
      return { token: store.createSession(row.id), user: { id: row.id, username: row.username } };
    },

    // Revokes one token everywhere (REST, and any later gateway connection).
    logout(token) {
      try { return store.deleteSession(token); } catch { return false; }
    },

    userFromToken(token) {
      try { return store.getSessionUser(token); } catch { return null; }
    },
  };
}
