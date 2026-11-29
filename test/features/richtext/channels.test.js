import test from 'node:test';
import assert from 'node:assert/strict';
import { channelQuery, rankChannels, applyChannelTags, insertMention, inline } from '../../../client/features/richtext.js';

// Channel tags: typed `#name`, offered from the space's channels, sent as `<#id>`.
const chans = [{ id: 'c1', name: 'general' }, { id: 'c2', name: '3d-assets' }, { id: 'c3', name: 'general-chat' }, { id: 'c4', name: 'v1.2' }];

test('the #query at the caret', () => {
  assert.deepEqual(channelQuery('#', 1), { start: 0, query: '' });
  assert.deepEqual(channelQuery('see #3d', 7), { start: 4, query: '3d' });
  assert.deepEqual(channelQuery('(#gen', 5), { start: 1, query: 'gen' });
  assert.deepEqual(channelQuery('see #3d-as and', 10), { start: 4, query: '3d-as' }, 'the caret, not the end, bounds it');
  assert.equal(channelQuery('see #3d ', 8), null, 'a space ends the tag');
  assert.equal(channelQuery('a#b', 3), null, 'not inside a word');
  assert.equal(channelQuery('## head', 2), null, 'not a heading');
  assert.equal(channelQuery('https://x.io/#top', 17), null, 'not a URL fragment');
  assert.equal(channelQuery('&#39', 4), null, 'not an entity');
  assert.equal(channelQuery('\\#general', 9), null, 'not escaped');
  assert.equal(channelQuery('no tag here', 11), null);
});

test('ranking: starts-with first, then contains, in list order', () => {
  assert.deepEqual(rankChannels('gen', chans).map((c) => c.id), ['c1', 'c3']);
  assert.deepEqual(rankChannels('chat', chans).map((c) => c.id), ['c3']);
  assert.deepEqual(rankChannels('', chans).map((c) => c.id), ['c1', 'c2', 'c3', 'c4']);
  assert.deepEqual(rankChannels('E', chans).map((c) => c.id), ['c1', 'c2', 'c3'], 'case-insensitive, contains after starts');
  assert.equal(rankChannels('', chans, 2).length, 2);
  assert.deepEqual(rankChannels('zzz', chans), []);
});

test('picking inserts #name and a space', () => {
  assert.deepEqual(insertMention('see #3d', 4, 7, '3d-assets', '#'), { value: 'see #3d-assets ', caret: 15 });
  assert.deepEqual(insertMention('#ge now', 0, 3, 'general', '#'), { value: '#general now', caret: 9 });
  assert.deepEqual(insertMention('@mi', 0, 3, 'mira'), { value: '@mira ', caret: 6 }, 'mentions unchanged');
});

test('typed #names become <#id>', () => {
  assert.equal(applyChannelTags('look in #3d-assets', chans), 'look in <#c2>');
  assert.equal(applyChannelTags('#general-chat and #general.', chans), '<#c3> and <#c1>.', 'the longest name wins; punctuation ends a tag');
  assert.equal(applyChannelTags('#GENERAL!', chans), '<#c1>!', 'case-insensitive');
  assert.equal(applyChannelTags('#v1.2, ok', chans), '<#c4>, ok', 'names with dots');
  assert.equal(applyChannelTags('(#general)', chans), '(<#c1>)');
  assert.equal(applyChannelTags('||#general||', chans), '||<#c1>||', 'inside a spoiler');
});

test('…but not where they are not tags', () => {
  assert.equal(applyChannelTags('#nope', chans), '#nope', 'unknown channels stay text');
  assert.equal(applyChannelTags('#generally', chans), '#generally', 'a longer word is not the channel');
  assert.equal(applyChannelTags('a#general', chans), 'a#general');
  assert.equal(applyChannelTags('`#general` and ```\n#general\n```', chans), '`#general` and ```\n#general\n```', 'code is left alone');
  assert.equal(applyChannelTags('`#general` then #general', chans), '`#general` then <#c1>', 'only outside code');
  assert.equal(applyChannelTags('# general', chans), '# general', 'a heading');
  assert.equal(applyChannelTags('https://x.io/#general', chans), 'https://x.io/#general', 'a URL fragment');
  assert.equal(applyChannelTags('\\#general', chans), '\\#general', 'escaped');
  assert.equal(applyChannelTags('#general', []), '#general');
  assert.equal(applyChannelTags(null, chans), null);
});

test('a sent tag survives the tokenizer as text for the inline rule', () => {
  const toks = inline('see <#c2> now');
  assert.ok(toks.every((t) => t.t === 'text'), JSON.stringify(toks));
  assert.equal(toks.map((t) => t.v).join(''), 'see <#c2> now');
});
