import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cmpId, upsert, mergeHistory, removeById, groupMessages, fmtTime, fmtDay, initials, hue,
  sortMembers, typingText, createTypingTracker, typingDue, errText,
} from '../../client/state.js';

const U = (id, username = 'u' + id) => ({ id, username });
const M = (id, author, at = '2026-03-10T12:00:00Z') => ({ id, author, created_at: at, content: 'c' + id });

test('cmpId orders decimal strings numerically, including big ids', () => {
  assert.ok(cmpId('9', '10') < 0);
  assert.ok(cmpId('123456789012345678901', '123456789012345678900') > 0);
  assert.equal(cmpId('5', '5'), 0);
});

test('upsert dedupes by id, replaces content and keeps order', () => {
  const a = U('1');
  let l = [];
  l = upsert(l, M('10', a));
  l = upsert(l, M('30', a));
  l = upsert(l, M('20', a));
  l = upsert(l, { ...M('20', a), content: 'new' });
  assert.deepEqual(l.map((m) => m.id), ['10', '20', '30']);
  assert.equal(l[1].content, 'new');
});

test('mergeHistory keeps held messages and sorts new ones in', () => {
  const a = U('1');
  const held = [{ ...M('20', a), content: 'fresh' }, M('30', a)];
  const out = mergeHistory(held, [M('10', a), M('20', a), M('5', a)]);
  assert.deepEqual(out.map((m) => m.id), ['5', '10', '20', '30']);
  assert.equal(out[2].content, 'fresh');
  assert.equal(mergeHistory(held, [M('20', a)]), held);
});

test('removeById is a no-op for unknown ids', () => {
  const l = [M('1', U('1'))];
  assert.equal(removeById(l, '2'), l);
  assert.deepEqual(removeById(l, '1'), []);
});

test('groupMessages groups by author within the gap and splits days', () => {
  const a = U('1'); const b = U('2');
  const g = groupMessages([
    M('1', a, '2026-03-10T12:00:00Z'), M('2', a, '2026-03-10T12:03:00Z'), M('3', b, '2026-03-10T12:04:00Z'),
    M('4', b, '2026-03-10T12:30:00Z'), M('5', b, '2026-03-14T12:30:00Z'),
  ]);
  assert.deepEqual(g.map((x) => x.items.map((m) => m.id)), [['1', '2'], ['3'], ['4'], ['5']]);
  assert.deepEqual(g.map((x) => x.newDay), [true, false, false, true]);
});

test('fmtTime and fmtDay handle same day, other days and junk', () => {
  const now = Date.parse('2026-03-10T12:00:00Z');
  assert.equal(fmtTime('nope'), '');
  assert.notEqual(fmtTime('2026-02-01T12:05:00Z', now), fmtTime('2026-03-10T12:05:00Z', now));
  assert.equal(fmtDay(now, now), 'Today');
  assert.equal(fmtDay(now - 86400000, now), 'Yesterday');
  assert.equal(fmtDay(NaN), '');
});

test('initials and hue are stable', () => {
  assert.equal(initials('Night Owls'), 'NO');
  assert.equal(initials('general'), 'GE');
  assert.equal(initials(''), '?');
  assert.equal(hue('abc'), hue('abc'));
  assert.ok(hue('abc') >= 0 && hue('abc') < 360);
});

test('sortMembers puts present users first, each sorted by name', () => {
  const mem = ['zed', 'Amy', 'bob', 'cat'].map((n, i) => ({ user: U(String(i), n) }));
  const pres = new Map([['0', 'online'], ['2', 'dnd'], ['3', 'offline']]);
  const { present, offline } = sortMembers(mem, pres);
  assert.deepEqual(present.map((m) => m.user.username), ['bob', 'zed']);
  assert.deepEqual(offline.map((m) => m.user.username), ['Amy', 'cat']);
});

test('typingText phrases one, two, three and many', () => {
  assert.equal(typingText([]), '');
  assert.equal(typingText(['A']), 'A is typing…');
  assert.equal(typingText(['A', 'B']), 'A and B are typing…');
  assert.equal(typingText(['A', 'B', 'C']), 'A, B and C are typing…');
  assert.equal(typingText(['A', 'B', 'C', 'D']), 'Several people are typing…');
});

test('typing tracker expires, scopes by channel and drops on remove', () => {
  const t = createTypingTracker(10000);
  t.add('c1', 'u1', 1000);
  t.add('c1', 'u2', 5000);
  t.add('c2', 'u3', 1000);
  assert.deepEqual(t.users('c1', 2000), ['u1', 'u2']);
  assert.deepEqual(t.users('c1', 2000, 'u1'), ['u2']);
  assert.deepEqual(t.users('c1', 12000), ['u2']);
  assert.deepEqual(t.users('c2', 12000), []);
  t.remove('c1', 'u2');
  assert.deepEqual(t.users('c1', 12000), []);
});

test('typingDue allows one call per 8 s per channel', () => {
  assert.equal(typingDue(null, 'c', 0), true);
  assert.equal(typingDue({ channelId: 'c', at: 1000 }, 'c', 8999), false);
  assert.equal(typingDue({ channelId: 'c', at: 1000 }, 'c', 9000), true);
  assert.equal(typingDue({ channelId: 'c', at: 1000 }, 'd', 1001), true);
});

test('errText maps codes and network failures', () => {
  assert.match(errText(Object.assign(new Error('x'), { status: 401, error: 'invalid_credentials' })), /Wrong username/);
  assert.match(errText(new TypeError('fetch failed')), /Cannot reach/);
  assert.equal(errText(Object.assign(new Error('odd'), { status: 500, error: 'boom' })), 'odd');
});

test('waitText rounds up and survives a missing wait', async () => {
  const { waitText } = await import('../../client/state.js');
  assert.equal(waitText(2.2), 'Slow down. Try again in 3 seconds.');
  assert.equal(waitText(1), 'Slow down. Try again in 1 second.');
  assert.match(waitText(undefined), /moment/);
  assert.match(waitText(-4), /moment/);
});

import { applyNewer, liveUpsert, shouldLoadNewer } from '../../client/state.js';

test('C2: applyNewer appends the next page and reports whether more newer messages remain', () => {
  const held = [M('10', U('1')), M('20', U('1'))];
  const page = [M('40', U('1')), M('30', U('1'))]; // newest first, as the API returns it
  const full = applyNewer(held, page, 2);
  assert.deepEqual(full.messages.map((m) => m.id), ['10', '20', '30', '40']);
  assert.equal(full.hasNewer, true);
  assert.equal(applyNewer(held, page, 3).hasNewer, false);
});

test('C2: liveUpsert keeps new live messages out of a window with a gap, but updates held ones', () => {
  const held = [M('10', U('1'))];
  assert.deepEqual(liveUpsert(held, M('99', U('1')), true).map((m) => m.id), ['10']);
  assert.deepEqual(liveUpsert(held, M('99', U('1')), false).map((m) => m.id), ['10', '99']);
  assert.equal(liveUpsert(held, { ...M('10', U('1')), content: 'x' }, true)[0].content, 'x');
});

test('C2: shouldLoadNewer needs a gap, an idle loader and a reader at the bottom', () => {
  const base = { hasNewer: true, loading: false, loadingNewer: false, nearBottom: true, count: 5 };
  assert.equal(shouldLoadNewer(base), true);
  for (const k of [{ hasNewer: false }, { loading: true }, { loadingNewer: true }, { nearBottom: false }, { count: 0 }]) {
    assert.equal(shouldLoadNewer({ ...base, ...k }), false);
  }
});

import { mergeDms, channelChanged } from '../../client/state.js';

test('C10: mergeDms puts READY dms into the channel map before the saved selection resolves', () => {
  const m = mergeDms(new Map(), [{ id: 'd1', type: 'dm', recipients: [U('2')] }, null]);
  assert.equal(m.get('d1').recipients[0].id, '2');
  assert.equal(mergeDms(new Map(), undefined).size, 0);
});

test('C3/C7: channelChanged is false for a same-channel around jump', () => {
  assert.equal(channelChanged('c1', 'c1'), false);
  assert.equal(channelChanged('c1', 'c2'), true);
});

test('orderMenu sorts the space menu into sections, destructive items last', async () => {
  const { orderMenu } = await import('../../client/state.js');
  const run = () => {};
  const out = orderMenu([
    { label: 'Audit log', run }, { label: 'Delete space', danger: true, run }, { label: 'Copy invite code', run },
    { label: 'Mute', run }, { label: 'Something new', run }, { label: 'Create channel', run }, { label: 'Invite people…', run }, { label: 'Space settings', run },
  ]);
  assert.deepEqual(out.map((i) => i.label), ['Invite people…', 'Copy invite code', 'Create channel', 'Space settings', 'Something new', 'Audit log', 'Mute', 'Delete space']);
  assert.deepEqual(out.map((i) => i.section), [0, 0, 1, 2, 2, 3, 4, 5]);
  assert.deepEqual(out.map((i) => i.sectionLabel), ['People', 'People', 'Channels', 'Space', 'Space', 'Moderation', 'You', undefined], 'each section is named; destructive items are not');
  assert.equal(out[1].run, run, 'items keep their own fields');
});
