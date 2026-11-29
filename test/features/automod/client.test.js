import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLines, linesText, newDraft, ruleToDraft, draftToBody, ruleSummary, alertTitle, rulesFromUpdate } from '../../../client/features/automod.js';

test('parseLines splits on lines and commas, trims, de-duplicates and caps', () => {
  assert.deepEqual(parseLines(' a \nb,c\n\n a '), ['a', 'b', 'c']);
  assert.deepEqual(parseLines(''), []); assert.deepEqual(parseLines(null), []);
  assert.equal(parseLines(Array.from({ length: 80 }, (_, i) => 'w' + i).join('\n')).length, 50);
  assert.equal(linesText(['a', 'b']), 'a\nb'); assert.equal(linesText(null), '');
});

test('draftToBody builds actions and checks the draft', () => {
  const d = { ...newDraft(), name: ' Swears ', keywords: 'bad\nworse', alert: true, alert_channel: 'c1', timeout: true, timeout_seconds: '300', block_message: ' no ' };
  const { body } = draftToBody(d);
  assert.deepEqual(body.actions, [{ type: 'block', message: 'no' }, { type: 'alert', channel_id: 'c1' }, { type: 'timeout', seconds: 300 }]);
  assert.equal(body.name, 'Swears'); assert.deepEqual(body.keywords, ['bad', 'worse']); assert.equal('mention_limit' in body, false);
  assert.match(draftToBody({ ...d, name: ' ' }).error, /name/);
  assert.match(draftToBody({ ...d, block: false, alert: false, timeout: false }).error, /action/);
  assert.match(draftToBody({ ...d, alert_channel: '' }).error, /channel/);
  assert.match(draftToBody({ ...d, keywords: '' }).error, /keyword/);
  assert.match(draftToBody({ ...d, keywords: 'k'.repeat(61) }).error, /60/);
  assert.match(draftToBody({ ...d, block_message: 'm'.repeat(151) }).error, /150/);
  const ms = draftToBody({ ...newDraft(), name: 'M', trigger: 'mention_spam', mention_limit: '7' }).body;
  assert.equal(ms.mention_limit, 7); assert.deepEqual(ms.keywords, []);
  for (const v of ['0', '51', 'x', '2.5', '']) assert.match(draftToBody({ ...newDraft(), name: 'M', trigger: 'mention_spam', mention_limit: v }).error, /mention limit/);
  const links = draftToBody({ ...newDraft(), name: 'L', trigger: 'links', allow_list: 'example.com', keywords: 'ignored' }).body;
  assert.deepEqual(links.keywords, []); assert.deepEqual(links.allow_list, ['example.com']);
});

test('ruleToDraft round-trips through draftToBody', () => {
  const rule = {
    name: 'R', enabled: false, trigger: 'keyword', keywords: ['a', 'b*'], allow_list: ['c'], mention_limit: null,
    actions: [{ type: 'alert', channel_id: 'c9' }, { type: 'timeout', seconds: 3600 }], exempt_roles: ['r1'], exempt_channels: ['x'],
  };
  const d = ruleToDraft(rule);
  assert.equal(d.block, false); assert.equal(d.alert_channel, 'c9'); assert.equal(d.timeout_seconds, 3600);
  const { body } = draftToBody(d);
  assert.deepEqual(body, { name: 'R', enabled: false, trigger: 'keyword', keywords: ['a', 'b*'], allow_list: ['c'], actions: rule.actions, exempt_roles: ['r1'], exempt_channels: ['x'] });
});

test('summaries and alert titles', () => {
  assert.equal(ruleSummary({ trigger: 'keyword', keywords: ['a'], actions: [{ type: 'block' }, { type: 'timeout' }] }), '1 keyword. Block, time out.');
  assert.equal(ruleSummary({ trigger: 'mention_spam', mention_limit: 4, actions: [{ type: 'alert' }] }), 'More than 4 mentions. Alert.');
  assert.equal(ruleSummary({ trigger: 'links', actions: [] }), 'Links. No actions.');
  assert.equal(alertTitle({ blocked: true, user: { username: 'carol' } }, 'general'), 'AutoMod blocked a message from carol in #general');
  assert.equal(alertTitle({ blocked: false, user: { username: 'carol' } }, null), 'AutoMod flagged a message from carol in a channel');
  assert.equal(alertTitle(null), 'AutoMod flagged a message from someone in a channel');
});

test('rulesFromUpdate only accepts a well-formed payload', () => {
  assert.deepEqual(rulesFromUpdate({ guild_id: 'g', rules: [] }), []);
  assert.equal(rulesFromUpdate({ guild_id: 'g' }), null); assert.equal(rulesFromUpdate(null), null);
});
