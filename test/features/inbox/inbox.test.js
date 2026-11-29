import { test } from 'node:test';
import assert from 'node:assert/strict';
import { key, likeEscape } from '../../../server/features/inbox.js';

test('message ids read back as one number however they are written', () => {
  assert.equal(key('123'), 123n);
  assert.equal(String(key('0123')), '123', 'so an unsave of 0123 reports message 123');
  assert.equal(key(9223372036854775807n), 9223372036854775807n);
  for (const bad of ['', '-1', '1.5', 'abc', '9223372036854775808', '12345678901234567890', null]) assert.equal(key(bad), null, String(bad));
});

test('names are matched literally in a LIKE pattern', () => {
  const BS = String.fromCharCode(92); // one backslash
  assert.equal(likeEscape('al_ice%'), `al${BS}_ice${BS}%`);
  assert.equal(likeEscape(`a${BS}b`), `a${BS}${BS}b`);
  assert.equal(likeEscape('plain'), 'plain');
});
