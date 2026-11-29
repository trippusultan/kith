import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanTag, MAX_TAG_LENGTH } from '../../../server/features/tags.js';
import { splitTags, tagCounts } from '../../../client/features/tags.js';

test('a tag is cleaned to lower case with one leading # dropped', () => {
  assert.equal(cleanTag('Recipe'), 'recipe');
  assert.equal(cleanTag('  #Book-Club_2 '), 'book-club_2');
  assert.equal(cleanTag('##x'), null, 'only one # is dropped');
  assert.equal(cleanTag('ÄPFEL'), 'äpfel', 'lower case in any script');
  assert.equal(cleanTag('ΚΑΦΕΣ'), 'καφες');
  assert.equal(cleanTag('हिंदी'), 'हिंदी', 'marks are part of a word');
  assert.equal(cleanTag('Café'), 'café', 'NFC');
  assert.equal(cleanTag('7wonders'), '7wonders');
  assert.equal(cleanTag('रोटी७'), 'रोटी७', 'digits in any script');
  assert.equal(cleanTag('٣days'), '٣days');
});

test('number signs that are not digits are not tags', () => {
  for (const bad of ['²', 'x²', '½', 'Ⅻ', 'step①']) assert.equal(cleanTag(bad), null, bad);
});

test('anything else is not a tag', () => {
  for (const bad of ['', '   ', '#', 'two words', 'a,b', '-lead', '_lead', 'semi;colon', '​', 'zero​width', 'x'.repeat(MAX_TAG_LENGTH + 1), 7, null, undefined, ['a']]) {
    assert.equal(cleanTag(bad), null, JSON.stringify(bad));
  }
  assert.equal(cleanTag('x'.repeat(MAX_TAG_LENGTH)), 'x'.repeat(MAX_TAG_LENGTH), '32 is fine');
  assert.equal(cleanTag('é'.repeat(MAX_TAG_LENGTH)), 'é'.repeat(MAX_TAG_LENGTH), 'counted in characters');
});

test('typed tags split on commas, spaces and new lines', () => {
  assert.deepEqual(splitTags('recipe, todo  #later\nbook-club,,'), ['recipe', 'todo', '#later', 'book-club']);
  assert.deepEqual(splitTags('   '), []);
  assert.deepEqual(splitTags(undefined), []);
});

test('tag counts are by name over the tagged messages', () => {
  const tagged = new Map([['1', { tags: ['todo', 'recipe'] }], ['2', { tags: ['recipe'] }]]);
  assert.deepEqual(tagCounts(tagged), [['recipe', 2], ['todo', 1]]);
  assert.deepEqual(tagCounts(new Map()), []);
});
