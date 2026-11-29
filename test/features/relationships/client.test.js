import test from 'node:test';
import assert from 'node:assert/strict';
import { tabItems, counts, applyUpdate, errorText, sectionsOf } from '../../../client/features/relationships.js';

const u = (id, username) => ({ id, username });
const rels = [
  { user: u('1', 'zed'), type: 'friend' }, { user: u('2', 'amy'), type: 'friend' },
  { user: u('3', 'bob'), type: 'outgoing' }, { user: u('4', 'cy'), type: 'incoming' }, { user: u('5', 'dan'), type: 'blocked' },
];

test('tabs filter and order', () => {
  const pres = new Map([['1', 'online'], ['2', 'offline']]);
  assert.deepEqual(tabItems(rels, 'all').map((r) => r.user.username), ['amy', 'zed']);
  assert.deepEqual(tabItems(rels, 'online', pres).map((r) => r.user.username), ['zed']);
  assert.deepEqual(tabItems(rels, 'pending').map((r) => r.user.username), ['cy', 'bob']);
  assert.deepEqual(tabItems(rels, 'blocked').map((r) => r.user.username), ['dan']);
  assert.deepEqual(tabItems(rels, 'nope'), []);
  assert.deepEqual(counts(rels), { friends: 2, incoming: 1, blocked: 1 });
});

test('applyUpdate sets, replaces and removes', () => {
  const m = new Map();
  applyUpdate(m, { user: u('9', 'x'), type: 'blocked' });
  assert.equal(m.get('9').type, 'blocked');
  applyUpdate(m, { user: u('9', 'x'), type: null });
  assert.equal(m.size, 0);
  applyUpdate(m, null); applyUpdate(m, {});
  assert.equal(m.size, 0);
});

test('sectionsOf splits friends by presence and pending by direction, dropping empty heads', () => {
  const r = (id, type) => ({ user: { id, username: 'u' + id }, type });
  const pres = new Map([['1', 'online'], ['2', 'offline'], ['3', 'idle']]);
  const all = sectionsOf([r('1', 'friend'), r('2', 'friend'), r('3', 'friend')], 'all', pres);
  assert.deepEqual(all.map(([head, rows]) => [head, rows.map((x) => x.user.id)]), [['online', ['1', '3']], ['offline', ['2']]]);
  const pending = sectionsOf([r('4', 'outgoing')], 'pending');
  assert.deepEqual(pending.map(([head, rows]) => [head, rows.length]), [['you asked', 1]], 'no "asking you" head without incoming');
  assert.deepEqual(sectionsOf([], 'blocked'), []);
  assert.deepEqual(sectionsOf([r('5', 'blocked')], 'blocked').map(([head]) => head), ['blocked']);
});

test('errorText maps statuses', () => {
  assert.equal(errorText({ status: 404 }), 'No user with that name');
  assert.equal(errorText({ error: 'already_friends' }), 'You are already friends');
  assert.equal(errorText({ status: 403 }), 'You cannot send a request to that user');
});
