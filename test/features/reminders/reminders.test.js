import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRemindAt, messageKey, MAX_AHEAD_MS } from '../../../server/features/reminders.js';
import { presetTime, PRESETS } from '../../../client/features/reminders.js';

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);

test('a reminder time is an ISO date or ms, from the lead to a year ahead', () => {
  assert.equal(parseRemindAt(new Date(NOW + 120000).toISOString(), NOW), NOW + 120000);
  assert.equal(parseRemindAt(NOW + 60000, NOW), NOW + 60000);
  assert.equal(parseRemindAt(NOW + 59999, NOW), null, 'too soon');
  assert.equal(parseRemindAt(NOW + MAX_AHEAD_MS, NOW), NOW + MAX_AHEAD_MS);
  assert.equal(parseRemindAt(NOW + MAX_AHEAD_MS + 1, NOW), null, 'over a year');
  assert.equal(parseRemindAt(NOW - 1, NOW, { minLeadMs: 0 }), null, 'never in the past');
  for (const bad of [undefined, null, '', ' ', 'later', {}, [], NaN, Infinity, false]) assert.equal(parseRemindAt(bad, NOW), null, String(bad));
});

test('message ids are decimal and within 64 bits', () => {
  assert.equal(messageKey('123'), 123n);
  assert.equal(messageKey('0123'), 123n, 'one message, however written');
  assert.equal(messageKey('9223372036854775807'), (1n << 63n) - 1n);
  for (const bad of ['9223372036854775808', '-1', '1.5', 'abc', '', null, '12345678901234567890']) assert.equal(messageKey(bad), null, String(bad));
});

test('the presets stand for 20 min, 1 h, 3 h and tomorrow at 9:00 local time', () => {
  const now = new Date(2026, 10, 29, 22, 47).getTime();
  assert.equal(presetTime('20m', now), now + 20 * 60000);
  assert.equal(presetTime('1h', now), now + 3600000);
  assert.equal(presetTime('3h', now), now + 3 * 3600000);
  assert.equal(presetTime('tomorrow', now), new Date(2026, 10, 30, 9, 0).getTime());
  assert.equal(presetTime('tomorrow', new Date(2026, 11, 31, 8, 0).getTime()), new Date(2027, 0, 1, 9, 0).getTime(), 'over the new year');
  assert.equal(presetTime('custom', now), null);
  assert.equal(presetTime('soonish', now), null);
  assert.deepEqual(PRESETS.map((p) => p.value), ['20m', '1h', '3h', 'tomorrow', 'custom']);
});
