import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newCode, normCode, extendUntil, emojiTokens, CODE_RE, BASE, PERKS } from '../../../server/features/hearth.js';
import { rewriteEmoji, perkRows, untilText } from '../../../client/features/hearth.js';

const DAY = 86400000;

test('codes are well formed, distinct and read back however they are typed', () => {
  const codes = new Set(Array.from({ length: 200 }, newCode));
  assert.equal(codes.size, 200);
  for (const c of codes) assert.match(c, CODE_RE);
  const c = [...codes][0];
  assert.equal(normCode(c.toLowerCase()), c);
  assert.equal(normCode(' ' + c.slice(7).replace(/-/g, '- ') + ' '), c, 'spaces and a missing prefix are fine');
  for (const bad of ['', 'HEARTH-', 'HEARTH-AAAA-AAAA-AAA1', 'HEARTH-AAAA-AAAA-AAAAA', null, 7]) assert.equal(normCode(bad), null, String(bad));
});

test('a membership extends from its end while it runs, else from now', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  assert.equal(extendUntil(null, 30, now), new Date(now + 30 * DAY).toISOString());
  const ahead = new Date(now + 10 * DAY).toISOString();
  assert.equal(extendUntil(ahead, 30, now), new Date(now + 40 * DAY).toISOString());
  const past = new Date(now - 10 * DAY).toISOString();
  assert.equal(extendUntil(past, 30, now), new Date(now + 30 * DAY).toISOString());
});

test('emoji tokens are found once each, in order', () => {
  assert.deepEqual(emojiTokens('a <:cat:12> b <:dog:34> <:cat:12> <:Bad:5> <:x:6> <:ok:7'), [{ id: '12', name: 'cat' }, { id: '34', name: 'dog' }]);
  assert.deepEqual(emojiTokens(undefined), []);
});

test('perks only ever raise the base', () => {
  for (const k of Object.keys(BASE)) assert.ok(PERKS[k] > BASE[k], k);
  const rows = perkRows(BASE, PERKS);
  assert.equal(rows.length, 5);
  assert.deepEqual(rows[0], { label: 'Message length', base: '2,000 characters', member: '4,000 characters' });
  assert.match(rows[1].base, /67/); assert.match(rows[1].member, /200/);
});

test('the send transform turns another space\'s emoji into a token, and nothing else', () => {
  const here = new Set(['wave']);
  const elsewhere = new Map([['cat', '12'], ['wave', '99']]);
  assert.equal(rewriteEmoji('hi :cat: and :wave:', here, elsewhere), 'hi <:cat:12> and :wave:', 'this space\'s own emoji stay as they are');
  assert.equal(rewriteEmoji(':cat::cat:', here, elsewhere), '<:cat:12><:cat:12>');
  assert.equal(rewriteEmoji('`:cat:` and ```\n:cat:\n``` and :cat:', here, elsewhere), '`:cat:` and ```\n:cat:\n``` and <:cat:12>', 'code is left alone');
  assert.equal(rewriteEmoji('<:cat:12> :dog: a:cat:', here, elsewhere), '<:cat:12> :dog: a:cat:', 'tokens, unknown names and words are left alone');
  assert.equal(rewriteEmoji('time 10:cat: ok', here, elsewhere), 'time 10:cat: ok');
});

test('end dates read as a day, month and year', () => {
  assert.equal(untilText('2027-03-03T10:00:00Z'), '3 March 2027');
  assert.equal(untilText(null), null);
});
