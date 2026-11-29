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

test('a folder name is trimmed to one line of 1 to 40 characters', async () => {
  const { cleanFolderName, MAX_FOLDER_NAME } = await import('../../../server/features/inbox.js');
  assert.equal(cleanFolderName('  To   read  '), 'To read');
  assert.equal(cleanFolderName('a\n\tb'), 'a b', 'line breaks become a space');
  assert.equal(cleanFolderName('x'.repeat(MAX_FOLDER_NAME)), 'x'.repeat(MAX_FOLDER_NAME));
  assert.equal(cleanFolderName('x'.repeat(MAX_FOLDER_NAME + 1)), null);
  for (const bad of ['', '   ', null, undefined, 7, {}, ['a']]) assert.equal(cleanFolderName(bad), null, String(bad));
});

test('the Saved tab shows all, the unfiled, or one folder', async () => {
  const { inFolder } = await import('../../../client/features/inbox.js');
  const ms = [{ id: '1', saved_folder_id: 'f1' }, { id: '2', saved_folder_id: null }, { id: '3' }, { id: '4', saved_folder_id: 'f2' }];
  assert.deepEqual(inFolder(ms, 'all').map((m) => m.id), ['1', '2', '3', '4']);
  assert.deepEqual(inFolder(ms, 'none').map((m) => m.id), ['2', '3'], 'no folder counts as unfiled');
  assert.deepEqual(inFolder(ms, 'f1').map((m) => m.id), ['1']);
  assert.deepEqual(inFolder(ms, 'gone').map((m) => m.id), []);
});
