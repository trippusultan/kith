import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fuzzyMatch, scoreItem, rank, pushRecent, highlightRuns, buildItems, stepChannel, keyAction, isTypingTarget, shortcutKeys, SHORTCUTS, queryTokens, install,
} from '../../../client/features/navigation.js';

const ev = (key, o = {}) => ({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, defaultPrevented: false, isComposing: false, ...o });
const item = (key, label, hint = '', kind = 'channel') => ({ key, kind, id: key.slice(2), label, hint });

test('fuzzyMatch: subsequence, case and accent insensitive, indices', () => {
  assert.equal(fuzzyMatch('xyz', 'general'), null);
  assert.equal(fuzzyMatch('abcd', 'abc'), null);
  assert.deepEqual(fuzzyMatch('gnl', 'General').indices, [0, 2, 6]);
  assert.deepEqual(fuzzyMatch('CAFE', 'Café').indices, [0, 1, 2, 3]);
  assert.deepEqual(fuzzyMatch('', 'x'), { score: 0, indices: [] });
  assert.deepEqual(fuzzyMatch('a b', 'ab').indices, [0, 1]); // spaces in a token are ignored
});

test('fuzzyMatch: prefers word starts, runs, exact', () => {
  const s = (q, t) => fuzzyMatch(q, t).score;
  assert.ok(s('gen', 'general') > s('gen', 'agenda-x'));
  assert.ok(s('team', 'team') > s('team', 'teammates'));
  assert.ok(s('ab', 'abxx') > s('ab', 'axxb'));
  assert.ok(s('bc', 'foo-bar-cat') > s('bc', 'abcdefgh'));
});

test('fuzzyMatch: picks the best placement, not the leftmost', () => {
  const r = fuzzyMatch('match', 'xm atch match');
  assert.deepEqual(r.indices, [8, 9, 10, 11, 12]);
});

test('fuzzyMatch: code point offsets for astral characters', () => {
  assert.deepEqual(fuzzyMatch('b', '😀b').indices, [1]);
  assert.deepEqual(highlightRuns('😀b', [1]), [{ text: '😀', hit: false }, { text: 'b', hit: true }]);
});

test('fuzzyMatch: handles long input quickly', () => {
  const t = 'ab'.repeat(500);
  const t0 = Date.now();
  assert.ok(fuzzyMatch('ababababababab', t));
  assert.ok(Date.now() - t0 < 500);
});

test('scoreItem: tokens match label or hint, all required', () => {
  const it = item('c:1', 'general', 'Book club');
  assert.ok(scoreItem('gen', it));
  assert.ok(scoreItem('gen book', it));
  assert.equal(scoreItem('gen zzz', it), null);
  assert.deepEqual(scoreItem('book', it).indices, []); // hint hits do not highlight the label
  assert.ok(scoreItem('gen', it).score > scoreItem('book', it).score);
  assert.equal(scoreItem('x', null), null);
  assert.deepEqual(queryTokens('  a  b '), ['a', 'b']);
});

test('rank: empty query lists recent picks first in recency order, then default order', () => {
  const items = [item('g:1', 'Alpha', '', 'guild'), item('c:2', 'general'), item('c:3', 'random'), item('u:4', 'bob', '', 'person')];
  assert.deepEqual(rank(items, '', ['u:4', 'c:3']).map((r) => r.item.key), ['u:4', 'c:3', 'g:1', 'c:2']);
  assert.deepEqual(rank(items, '   ', []).map((r) => r.item.key), ['g:1', 'c:2', 'c:3', 'u:4']);
  assert.deepEqual(rank(items, '', ['nope']).map((r) => r.item.key), ['g:1', 'c:2', 'c:3', 'u:4']);
});

test('rank: filters, best match first, recency breaks near ties', () => {
  const items = [item('c:1', 'random'), item('c:2', 'general'), item('c:3', 'gaming')];
  assert.equal(rank(items, 'zzz').length, 0);
  assert.equal(rank(items, 'gen')[0].item.key, 'c:2');
  const tie = [item('c:1', 'dev-one'), item('c:2', 'dev-two')];
  assert.equal(rank(tie, 'dev')[0].item.key, 'c:1'); // stable without history
  assert.equal(rank(tie, 'dev', ['c:2'])[0].item.key, 'c:2'); // recent wins
  assert.equal(rank([item('c:1', 'general'), item('c:2', 'xg-x-e-x-n')], 'gen', ['c:2'])[0].item.key, 'c:1'); // a much better match still wins
});

test('rank: carries indices, honors limit, tolerates junk', () => {
  const items = Array.from({ length: 80 }, (_, i) => item('c:' + i, 'chan' + i));
  assert.equal(rank(items, 'chan').length, 50);
  assert.equal(rank(items, 'chan', [], { limit: 3 }).length, 3);
  assert.deepEqual(rank([item('c:1', 'abc')], 'ac')[0].indices, [0, 2]);
  assert.deepEqual(rank(null, 'a'), []);
  assert.equal(rank([item('c:1', 'a')], 'a', null).length, 1);
});

test('pushRecent: moves to front, dedupes, caps', () => {
  assert.deepEqual(pushRecent(['a', 'b'], 'b'), ['b', 'a']);
  assert.deepEqual(pushRecent(null, 'x'), ['x']);
  assert.deepEqual(pushRecent(['a', 'b', 'c'], 'd', 3), ['d', 'a', 'b']);
});

test('highlightRuns merges adjacent runs', () => {
  assert.deepEqual(highlightRuns('general', [0, 1, 6]), [{ text: 'ge', hit: true }, { text: 'nera', hit: false }, { text: 'l', hit: true }]);
  assert.deepEqual(highlightRuns('abc', []), [{ text: 'abc', hit: false }]);
  assert.deepEqual(highlightRuns('', [0]), []);
  assert.deepEqual(highlightRuns(null, null), []);
});

test('buildItems: guilds, channels, DMs, people; skips threads, self, duplicates', () => {
  const guilds = new Map([
    ['1', { id: '1', name: 'Book club', channels: [{ id: '10', name: 'general', type: 'text' }, { id: '11', name: 'talk', type: 'voice' }, { id: '12', name: 't', type: 'thread' }], members: [{ user: { id: 'me', username: 'me' } }, { user: { id: 'u2', username: 'bob' } }] }],
    ['2', { id: '2', name: 'Chess', channels: [], members: [{ user: { id: 'u2', username: 'bob' } }, { user: { id: 'u3', username: 'cy' } }] }],
  ]);
  const channels = new Map([['50', { id: '50', type: 'dm', name: null }], ['10', { id: '10', type: 'text' }]]);
  const items = buildItems({ guilds, channels, meId: 'me', titleOf: () => 'Dana', nameOf: (u) => u.username.toUpperCase(), canDM: true });
  assert.deepEqual(items.map((i) => i.key), ['g:1', 'g:2', 'c:10', 'c:11', 'c:50', 'u:u2', 'u:u3']);
  assert.equal(items.find((i) => i.key === 'c:10').hint, 'Book club');
  assert.equal(items.find((i) => i.key === 'c:11').voice, true);
  assert.equal(items.find((i) => i.key === 'c:50').label, 'Dana');
  assert.equal(items.find((i) => i.key === 'u:u2').label, 'BOB');
  assert.equal(items.find((i) => i.key === 'u:u2').hint, 'bob');
  assert.equal(buildItems({ guilds, channels, meId: 'me' }).some((i) => i.kind === 'person'), false); // no openDM service
  assert.deepEqual(buildItems(), []);
  assert.deepEqual(buildItems({ guilds: [null, { id: '9', name: 'X' }] }).map((i) => i.key), ['g:9']);
});

test('stepChannel: wraps, skips current, unread filter', () => {
  const ids = ['a', 'b', 'c', 'd'];
  assert.equal(stepChannel(ids, 'a', 1), 'b');
  assert.equal(stepChannel(ids, 'd', 1), 'a');
  assert.equal(stepChannel(ids, 'a', -1), 'd');
  assert.equal(stepChannel(ids, 'zz', 1), 'a');
  assert.equal(stepChannel(ids, 'zz', -1), 'd');
  assert.equal(stepChannel(ids, null, 1), 'a');
  assert.equal(stepChannel(['a'], 'a', 1), null);
  assert.equal(stepChannel([], 'a', 1), null);
  assert.equal(stepChannel(null, 'a', 1), null);
  const unread = new Set(['c', 'a']);
  const f = (id) => unread.has(id);
  assert.equal(stepChannel(ids, 'a', 1, f), 'c');
  assert.equal(stepChannel(ids, 'c', 1, f), 'a');
  assert.equal(stepChannel(ids, 'b', -1, f), 'a');
  assert.equal(stepChannel(ids, 'a', -1, f), 'c');
  assert.equal(stepChannel(ids, 'a', 1, () => false), null);
  assert.equal(stepChannel(ids, 'a', 1, (id) => id === 'a'), null); // only the current one is unread
  assert.equal(stepChannel(ids, 'a', 0), 'b'); // dir 0 behaves as forward
});

test('keyAction: switcher, help, composer, mod handling', () => {
  assert.equal(keyAction(ev('k', { ctrlKey: true })), 'switcher');
  assert.equal(keyAction(ev('K', { metaKey: true })), 'switcher');
  assert.equal(keyAction(ev('k', { ctrlKey: true }), { typing: true }), 'switcher'); // works while typing
  assert.equal(keyAction(ev('k')), null);
  assert.equal(keyAction(ev('k', { ctrlKey: true, shiftKey: true })), null);
  assert.equal(keyAction(ev('k', { ctrlKey: true, altKey: true })), null);
  assert.equal(keyAction(ev('/', { ctrlKey: true })), 'help');
  assert.equal(keyAction(ev('/', { metaKey: true, shiftKey: true }), { typing: true }), 'help');
  assert.equal(keyAction(ev('e', { ctrlKey: true })), 'composer');
  assert.equal(keyAction(ev('e', { metaKey: true })), 'composer');
  assert.equal(keyAction(ev('e', { ctrlKey: true }), { typing: true }), null); // only outside fields
  assert.equal(keyAction(ev('a', { ctrlKey: true })), null);
  assert.equal(keyAction(ev('c', { ctrlKey: true }), { typing: true }), null);
});

test('keyAction: channel stepping with Alt', () => {
  assert.equal(keyAction(ev('ArrowUp', { altKey: true })), 'prev-channel');
  assert.equal(keyAction(ev('ArrowDown', { altKey: true })), 'next-channel');
  assert.equal(keyAction(ev('ArrowUp', { altKey: true, shiftKey: true })), 'prev-unread');
  assert.equal(keyAction(ev('ArrowDown', { altKey: true, shiftKey: true })), 'next-unread');
  assert.equal(keyAction(ev('ArrowDown', { altKey: true }), { typing: true }), 'next-channel');
  assert.equal(keyAction(ev('ArrowDown', { altKey: true, ctrlKey: true })), null);
  assert.equal(keyAction(ev('ArrowLeft', { altKey: true })), null);
});

test('keyAction: plain keys are never taken while typing, so Enter/Escape/arrows stay with fields', () => {
  for (const key of ['Enter', 'ArrowUp', 'ArrowDown', 'Escape', 'Tab', 'PageUp', 'PageDown', ' ', 'a']) {
    assert.equal(keyAction(ev(key), { typing: true, panelOpen: true }), null, key);
  }
  assert.equal(keyAction(ev('Enter')), null);
  assert.equal(keyAction(ev('ArrowUp')), null);
  assert.equal(keyAction(ev('ArrowDown')), null);
  assert.equal(keyAction(ev('Tab')), null);
});

test('keyAction: Page Up/Down, Escape', () => {
  assert.equal(keyAction(ev('PageUp')), 'page-up');
  assert.equal(keyAction(ev('PageDown')), 'page-down');
  assert.equal(keyAction(ev('PageDown'), { scrollsItself: true }), null);
  assert.equal(keyAction(ev('PageDown', { shiftKey: true })), null);
  assert.equal(keyAction(ev('Escape'), { panelOpen: true }), 'close-panel');
  assert.equal(keyAction(ev('Escape')), null);
});

test('keyAction: ignores handled, composing and dialog-open keys', () => {
  assert.equal(keyAction(ev('k', { ctrlKey: true, defaultPrevented: true })), null);
  assert.equal(keyAction(ev('k', { ctrlKey: true, isComposing: true })), null);
  assert.equal(keyAction(ev('k', { ctrlKey: true }), { dialogOpen: true }), null);
  assert.equal(keyAction(ev('Escape'), { dialogOpen: true, panelOpen: true }), null);
  assert.equal(keyAction(null), null);
  assert.equal(keyAction({}), null);
});

test('isTypingTarget', () => {
  assert.equal(isTypingTarget({ tagName: 'TEXTAREA' }), true);
  assert.equal(isTypingTarget({ tagName: 'input', type: 'text' }), true);
  assert.equal(isTypingTarget({ tagName: 'INPUT', type: 'search' }), true);
  assert.equal(isTypingTarget({ tagName: 'INPUT' }), true);
  assert.equal(isTypingTarget({ tagName: 'INPUT', type: 'checkbox' }), false);
  assert.equal(isTypingTarget({ tagName: 'SELECT' }), true);
  assert.equal(isTypingTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isTypingTarget({ tagName: 'BUTTON' }), false);
  assert.equal(isTypingTarget(null), false);
});

test('shortcut table: labels per platform, every entry maps to a real action', () => {
  assert.deepEqual(shortcutKeys(SHORTCUTS[0]), ['Ctrl', 'K']);
  assert.deepEqual(shortcutKeys(SHORTCUTS[0], true), ['⌘', 'K']);
  assert.deepEqual(shortcutKeys(SHORTCUTS.find((s) => s.id === 'next-unread'), true), ['⌥', '⇧', '↓']);
  const probes = {
    switcher: ev('k', { ctrlKey: true }), help: ev('/', { ctrlKey: true }), composer: ev('e', { ctrlKey: true }),
    'prev-channel': ev('ArrowUp', { altKey: true }), 'next-channel': ev('ArrowDown', { altKey: true }),
    'prev-unread': ev('ArrowUp', { altKey: true, shiftKey: true }), 'next-unread': ev('ArrowDown', { altKey: true, shiftKey: true }),
    'page-up': ev('PageUp'), 'page-down': ev('PageDown'), 'close-panel': ev('Escape'),
  };
  assert.deepEqual(SHORTCUTS.map((s) => s.id).sort(), Object.keys(probes).sort());
  for (const [id, e] of Object.entries(probes)) assert.equal(keyAction(e, { panelOpen: true }), id);
});

test('install is exported as a function', () => {
  assert.equal(typeof install, 'function');
});
