import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanNote, MAX_NOTE } from '../../../server/features/notes.js';

test('a note is trimmed text of at most 256 characters; empty means delete', () => {
  assert.equal(cleanNote('  brings tea  '), 'brings tea');
  assert.equal(cleanNote('   '), '', 'blank clears the note');
  assert.equal(cleanNote('x'.repeat(MAX_NOTE)), 'x'.repeat(MAX_NOTE));
  assert.equal(cleanNote('x'.repeat(MAX_NOTE + 1)), null, 'the limit counts before trimming');
  for (const bad of [null, undefined, 7, {}, ['a']]) assert.equal(cleanNote(bad), null, String(bad));
});
