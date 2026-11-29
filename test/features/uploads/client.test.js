import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSize, admit, safeUrl, isImage } from '../../../client/features/uploads.js';
import { findEmoji, suggestName, NAME_RE } from '../../../client/features/emoji.js';

test('formatSize', () => {
  assert.equal(formatSize(0), '0 B');
  assert.equal(formatSize(1536), '1.5 KB');
  assert.equal(formatSize(2 * 1048576), '2.0 MB');
  assert.equal(formatSize(20 * 1048576), '20 MB');
});

test('admit enforces the count and size limits', () => {
  const f = (n, size = 10) => ({ name: n, size });
  assert.deepEqual(admit(0, [f('a'), f('b')]).accepted.map((x) => x.name), ['a', 'b']);
  const r = admit(3, [f('a'), f('b')]);
  assert.equal(r.accepted.length, 1); assert.equal(r.problems.length, 1);
  const big = admit(0, [f('big', 68 * 1048576), f('ok')]);
  assert.deepEqual(big.accepted.map((x) => x.name), ['ok']); assert.match(big.problems[0], /big/);
});

test('only server attachment urls are linked', () => {
  assert.equal(safeUrl('/api/attachments/ab/x.png'), '/api/attachments/ab/x.png');
  assert.equal(safeUrl('javascript:alert(1)'), null);
  assert.equal(safeUrl('//evil.example/x'), null);
  assert.ok(isImage({ content_type: 'image/gif' })); assert.ok(!isImage({ content_type: 'application/octet-stream' }));
});

test('emoji helpers', () => {
  assert.equal(findEmoji([{ name: 'a_b', id: '1' }], 'a_b').id, '1');
  assert.equal(findEmoji(undefined, 'a_b'), undefined);
  assert.equal(suggestName('Party Blob!.PNG'), 'party_blob');
  assert.equal(suggestName('x.png'), '');
  assert.ok(NAME_RE.test('ab') && !NAME_RE.test('A_b') && !NAME_RE.test('a'));
  assert.ok(suggestName('y'.repeat(60) + '.png').length <= 32);
});

import { uploadError, dropsPending, idsOf } from '../../../client/features/uploads.js';

test('C6: a rate-limited upload carries retry_after and is marked toasted', () => {
  const e = uploadError(429, { error: 'rate_limited', message: 'Slow down.', retry_after: 42 }, '42');
  assert.equal(e.toasted, true); assert.equal(e.retry_after, 42); assert.equal(e.status, 429);
  assert.equal(uploadError(429, null, '7').retry_after, 7); // header only
  assert.equal(uploadError(500, { error: 'x' }, null).toasted, undefined); // other errors still toast
});

test('C7: pending files drop only on a real channel change, and the snapshot keeps its ids', () => {
  assert.equal(dropsPending('a', 'a'), false);
  assert.equal(dropsPending('b', 'a'), true);
  assert.equal(dropsPending('b', null), false);
  const mine = [{ att: { id: 'x' } }, { att: { id: 'y' } }];
  const items = mine.slice(); items.length = 0; // the tray was cleared mid-upload
  assert.deepEqual(idsOf(mine), ['x', 'y']);
});
