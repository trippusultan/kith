import test from 'node:test';
import assert from 'node:assert/strict';
import { codeFromHash, expiryText, inviteLink, isDead, usesText, AGES, USES } from '../../../client/features/invites2.js';

const NOW = Date.parse('2026-01-01T00:00:00Z');
const at = (s) => new Date(NOW + s * 1000).toISOString();

test('expiryText', () => {
  assert.equal(expiryText({ expires_at: null }, NOW), 'Never expires');
  assert.equal(expiryText({ expires_at: at(-5) }, NOW), 'Expired');
  assert.equal(expiryText({ expires_at: at(30) }, NOW), 'Expires in 1 minute');
  assert.equal(expiryText({ expires_at: at(7200) }, NOW), 'Expires in 2 hours');
  assert.equal(expiryText({ expires_at: at(86400 * 3) }, NOW), 'Expires in 3 days');
});

test('isDead and usesText', () => {
  assert.equal(isDead({ expires_at: null, max_uses: 0, uses: 9 }, NOW), false);
  assert.equal(isDead({ expires_at: at(-1), max_uses: 0, uses: 0 }, NOW), true);
  assert.equal(isDead({ expires_at: null, max_uses: 2, uses: 2 }, NOW), true);
  assert.equal(usesText({ max_uses: 5, uses: 3 }), '3 of 5 uses');
  assert.equal(usesText({ max_uses: 0, uses: 1 }), '1 use');
  assert.equal(usesText({ max_uses: 0, uses: 0 }), '0 uses');
});

test('link round trip and option lists', () => {
  assert.equal(codeFromHash(new URL(inviteLink('http://x', 'abcDEF12')).hash), 'abcDEF12');
  assert.equal(codeFromHash('#invite=a/b'), null);
  assert.equal(codeFromHash(''), null);
  assert.deepEqual(AGES.map((a) => Number(a.value)).sort((a, b) => a - b), [0, 1800, 3600, 21600, 43200, 86400, 604800]);
  assert.ok(USES.every((u) => Number(u.value) >= 0 && Number(u.value) <= 100));
});
