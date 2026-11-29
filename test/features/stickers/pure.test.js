import test from 'node:test';
import assert from 'node:assert/strict';
import { safeUrl, nameOk, tagsOk, suggestName, pickerGroups } from '../../../client/features/stickers.js';
import { cleanName, cleanTags } from '../../../server/features/stickers.js';

const U = (c) => '/api/sticker-media/' + c.repeat(32);

test('safeUrl accepts only the sticker media route', () => {
  assert.equal(safeUrl(U('a')), U('a'));
  for (const bad of [null, 5, 'javascript:alert(1)', '/api/sticker-media/xyz', '//evil.com/' + 'a'.repeat(32), U('a') + '?x', 'https://x.test' + U('a')]) assert.equal(safeUrl(bad), null);
});

test('name and tag rules match the server', () => {
  for (const [v, ok] of [['ab', true], [' a ', false], ['x'.repeat(30), true], ['x'.repeat(31), false], [5, false], ['  ok  ', true]]) {
    assert.equal(nameOk(v), ok, String(v));
    assert.equal(cleanName(v) !== null, ok, String(v));
  }
  for (const [v, ok] of [['', true], ['t'.repeat(50), true], ['t'.repeat(51), false], [null, false]]) {
    assert.equal(tagsOk(v), ok);
    assert.equal(cleanTags(v) !== null, ok);
  }
});

test('suggestName', () => {
  assert.equal(suggestName('Happy_Cat-2.png'), 'Happy Cat 2');
  assert.equal(suggestName('a.png'), '');
  assert.equal(suggestName('x'.repeat(60) + '.gif').length, 30);
});

test('pickerGroups filters by name and tags and drops empty guilds and bad urls', () => {
  const guilds = [
    { id: '1', name: 'One', stickers: [{ id: 'a', name: 'Wave', tags: 'hello,hi', url: U('a') }, { id: 'b', name: 'Cat', tags: '', url: U('b') }, { id: 'c', name: 'Bad', url: 'x' }] },
    { id: '2', name: 'Two', stickers: [] }, { id: '3', name: 'Three' },
  ];
  assert.deepEqual(pickerGroups(guilds).map((g) => g.stickers.map((s) => s.id)), [['a', 'b']]);
  assert.deepEqual(pickerGroups(guilds, ' HI ')[0].stickers.map((s) => s.id), ['a']);
  assert.deepEqual(pickerGroups(guilds, 'cat')[0].stickers.map((s) => s.id), ['b']);
  assert.deepEqual(pickerGroups(guilds, 'zzz'), []);
  assert.deepEqual(pickerGroups(null), []);
});
