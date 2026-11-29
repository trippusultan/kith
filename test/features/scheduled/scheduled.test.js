import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSendAt, MAX_AHEAD_MS } from '../../../server/features/scheduled.js';
import { whenText, defaultSendAt } from '../../../client/features/scheduled.js';

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);

test('a send time is an ISO date or ms, at least the lead ahead and at most 30 days', () => {
  assert.equal(parseSendAt(new Date(NOW + 120000).toISOString(), NOW), NOW + 120000);
  assert.equal(parseSendAt(NOW + 60000, NOW), NOW + 60000, 'exactly the lead is fine');
  assert.equal(parseSendAt(NOW + 59999, NOW), null, 'too soon');
  assert.equal(parseSendAt(NOW + MAX_AHEAD_MS, NOW), NOW + MAX_AHEAD_MS, 'exactly 30 days is fine');
  assert.equal(parseSendAt(NOW + MAX_AHEAD_MS + 1, NOW), null, 'too far');
  assert.equal(parseSendAt(NOW - 1000, NOW, { minLeadMs: 0 }), null, 'never in the past');
  assert.equal(parseSendAt(NOW, NOW, { minLeadMs: 0 }), NOW);
  assert.equal(parseSendAt(NOW + 60000.6, NOW), NOW + 60001, 'whole ms');
  for (const bad of [undefined, null, '', '   ', 'soon', {}, [], NaN, Infinity, true]) assert.equal(parseSendAt(bad, NOW), null, String(bad));
});

test('the send time reads as a short phrase in local time', () => {
  const now = new Date(2026, 10, 29, 12, 0).getTime();
  assert.equal(whenText(new Date(now + 30000).toISOString(), now), 'any moment now');
  assert.equal(whenText(new Date(now + 5 * 60000).toISOString(), now), 'in 5 min');
  assert.equal(whenText(new Date(2026, 10, 29, 18, 30).toISOString(), now), 'today at 18:30');
  assert.equal(whenText(new Date(2026, 10, 30, 9, 5).toISOString(), now), 'tomorrow at 09:05');
  assert.match(whenText(new Date(2026, 11, 3, 7, 0).toISOString(), now), / at 07:00$/);
  assert.doesNotMatch(whenText(new Date(2026, 11, 3, 7, 0).toISOString(), now), /^(today|tomorrow)/);
  assert.equal(whenText('not a date', now), '');
});

test('the default send time is an hour ahead on the next five minutes', () => {
  const at = Date.parse(defaultSendAt(NOW + 2 * 60000));
  assert.equal(at % 300000, 0);
  assert.ok(at >= NOW + 2 * 60000 + 3600000 && at < NOW + 2 * 60000 + 3600000 + 300000);
});
