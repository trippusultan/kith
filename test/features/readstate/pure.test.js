import test from 'node:test';
import assert from 'node:assert/strict';
import { cmpId, createReadStore, firstUnread, shouldMark } from '../../../client/features/readstate.js';

test('cmpId compares big decimal ids numerically', () => {
  assert.equal(cmpId('9', '10'), -1);
  assert.equal(cmpId('9007199254740993', '9007199254740992'), 1);
  assert.equal(cmpId('5', '5'), 0);
  assert.equal(cmpId('x', '0'), 0);
});

const ready = { read_states: [{ channel_id: 'c1', last_read_id: '10', mention_count: 2 }], channel_heads: { c1: '20', c2: '5' } };

test('store: unread is head > last read, muted keeps mentions', () => {
  const s = createReadStore(); s.load(ready);
  assert.deepEqual(s.info('c1'), { unread: true, mentions: 2 });
  assert.deepEqual(s.info('c1', true), { unread: false, mentions: 2 });
  assert.deepEqual(s.info('c2'), { unread: true, mentions: 0 }, 'no row reads as nothing read');
  assert.deepEqual(s.info('nope'), { unread: false, mentions: 0 });
});

test('store: marks only move forward and clear mentions', () => {
  const s = createReadStore(); s.load(ready);
  assert.equal(s.markLocal('c1', '15'), true);
  assert.equal(s.lastRead('c1'), '15'); assert.equal(s.mentions('c1'), 0);
  s.applyUpdate({ channel_id: 'c1', last_read_id: '12', mention_count: 0 });
  assert.equal(s.lastRead('c1'), '15', 'an older echo never moves it back');
  assert.equal(s.markLocal('c1', '15'), false);
  assert.equal(s.markLocal('c1', 'junk'), false);
});

test('store: created messages', () => {
  const s = createReadStore(); s.load(ready);
  s.onCreate({ id: '30', channel_id: 'c1', author: { id: 'u2' }, mentions: ['me'] }, 'me', false);
  assert.equal(s.mentions('c1'), 3); assert.equal(s.head('c1'), '30');
  s.onCreate({ id: '31', channel_id: 'c1', author: { id: 'u2' }, mentions: [] }, 'me', false);
  assert.equal(s.mentions('c1'), 3, 'plain message adds none');
  s.onCreate({ id: '6', channel_id: 'd', author: { id: 'u2' } }, 'me', true);
  assert.equal(s.mentions('d'), 1, 'every DM message counts');
  s.onCreate({ id: '40', channel_id: 'c1', author: { id: 'me' }, mentions: ['me'] }, 'me', false);
  assert.equal(s.mentions('c1'), 3, 'own messages never count');
  assert.equal(s.lastRead('c1'), '40', 'own messages count as read');
  assert.equal(s.info('c1').unread, false);
});

test('store: deleting the newest message does not leave the channel unread', () => {
  const s = createReadStore(); s.load(ready);
  assert.equal(s.onDelete({ channel_id: 'c1', id: '19' }), false);
  assert.equal(s.onDelete({ channel_id: 'c1', id: '20' }), true);
  assert.equal(s.info('c1').unread, false);
  s.removeChannel('c1'); assert.equal(s.head('c1'), null);
});

test('store: load ignores junk', () => {
  const s = createReadStore(); s.load({ read_states: [null, { channel_id: 3 }, { channel_id: 'a', last_read_id: 'x' }], channel_heads: { a: 'bad' } });
  assert.deepEqual(s.info('a'), { unread: false, mentions: 0 });
  s.load(undefined); s.reset();
});

test('firstUnread skips own messages and incomplete history', () => {
  const ms = [{ id: '10', author: { id: 'a' } }, { id: '11', author: { id: 'me' } }, { id: '12', author: { id: 'a' } }];
  assert.equal(firstUnread(ms, '10', 'me', true).id, '12');
  assert.equal(firstUnread(ms, '0', 'me', true), null, 'never read: no divider');
  assert.equal(firstUnread(ms.slice(2), '10', 'me', false), null, 'older history may hold the real first unread');
  assert.equal(firstUnread(ms.slice(2), '10', 'me', true).id, '12');
  assert.equal(firstUnread(ms, '12', 'me', true), null);
});

test('shouldMark needs open, focused, at the bottom and something newer', () => {
  const base = { open: true, focused: true, atBottom: true, newest: '9', lastRead: '3' };
  assert.equal(shouldMark(base), true);
  for (const k of ['open', 'focused', 'atBottom']) assert.equal(shouldMark({ ...base, [k]: false }), false);
  assert.equal(shouldMark({ ...base, lastRead: '9' }), false);
  assert.equal(shouldMark({ ...base, newest: null }), false);
});
