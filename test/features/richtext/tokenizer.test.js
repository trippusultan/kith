import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, inline, plainText, mentionAt, mentionQuery, rankCandidates, insertMention, shouldNotify } from '../../../client/features/richtext.js';

const T = (v) => ({ t: 'text', v });
const sh = (tokens) => tokens.map((t) => (t.t === 'text' ? t.v : t.t === 'code' ? '`' + t.v + '`' : t.t === 'link' ? '<' + t.v + '>' : t.t + '(' + sh(t.c) + ')')).join('');

test('plain text and the basic markers', () => {
  assert.deepEqual(inline('hello'), [T('hello')]);
  assert.equal(sh(inline('a **b** c')), 'a b(b) c');
  assert.equal(sh(inline('a *b* _c_ d')), 'a i(b) i(c) d');
  assert.equal(sh(inline('~~gone~~')), 's(gone)');
  assert.equal(sh(inline('`x*y*`')), '`x*y*`');
});

test('nesting', () => {
  assert.equal(sh(inline('**a *b* c**')), 'b(a i(b) c)');
  assert.equal(sh(inline('***both***')), 'i(b(both))');
  assert.equal(sh(inline('~~**x**~~')), 's(b(x))');
  assert.equal(sh(inline('*a **b** c*')), 'i(a b(b) c)');
});

test('unclosed and malformed markers stay literal', () => {
  assert.equal(sh(inline('**open')), '**open');
  assert.equal(sh(inline('a * b * c')), 'a * b * c');
  assert.equal(sh(inline('2 * 3 * 4')), '2 * 3 * 4');
  assert.equal(sh(inline('****')), '****');
  assert.equal(sh(inline('~one~')), '~one~');
  assert.equal(sh(inline('`open')), '`open');
  assert.equal(sh(inline('snake_case_name')), 'snake_case_name');
  assert.equal(sh(inline('**a *b**')), '*i(a i(b))');
});

test('code spans protect their content', () => {
  assert.equal(sh(inline('`**not bold**` and **bold**')), '`**not bold**` and b(bold)');
  assert.equal(sh(inline('`` a`b ``')), '`a`b`');
  assert.equal(sh(inline('`http://x.com`')), '`http://x.com`');
  assert.equal(sh(inline('*a `b*` c*')), 'i(a `b*` c)');
});

test('escapes', () => {
  assert.equal(sh(inline('\\*not italic\\*')), '*not italic*');
  assert.equal(sh(inline('a \\\\ b')), 'a \\ b');
  assert.equal(sh(inline('\\x stays')), '\\x stays');
  assert.equal(sh(inline('\\`no code`')), '`no code`');
  assert.equal(tokenize('\\> hi')[0].type, 'text');
  assert.equal(sh(tokenize('\\> hi')[0].inline), '> hi');
});

test('urls and trailing punctuation', () => {
  assert.equal(sh(inline('see https://example.com/a?b=1.')), 'see <https://example.com/a?b=1>.');
  assert.equal(sh(inline('(https://example.com/x)')), '(<https://example.com/x>)');
  assert.equal(sh(inline('https://en.wikipedia.org/wiki/A_(b)')), '<https://en.wikipedia.org/wiki/A_(b)>');
  assert.equal(sh(inline('**https://example.com**')), 'b(<https://example.com>)');
  assert.equal(sh(inline('hi, http://a.co!?')), 'hi, <http://a.co>!?');
  assert.equal(sh(inline('HTTP://A.CO/x')), '<HTTP://A.CO/x>');
  assert.equal(sh(inline('ftp://example.com javascript:alert(1)')), 'ftp://example.com javascript:alert(1)');
  assert.equal(sh(inline('xhttp://example.com')), 'xhttp://example.com');
  assert.equal(sh(inline('http://')), 'http://');
  assert.equal(sh(inline('https://.')), 'https://.');
  assert.equal(sh(inline('http://a.co/<b>')), '<http://a.co/><b>');
});

test('blocks: fences and quotes', () => {
  assert.deepEqual(tokenize('```js\nlet a = 1;\n```'), [{ type: 'code', lang: 'js', text: 'let a = 1;' }]);
  assert.deepEqual(tokenize('```\n**x**\n```'), [{ type: 'code', lang: '', text: '**x**' }]);
  assert.deepEqual(tokenize('```inline```'), [{ type: 'code', lang: '', text: 'inline' }]);
  const b = tokenize('before\n```\ncode\n```\nafter');
  assert.deepEqual(b.map((x) => x.type), ['text', 'code', 'text']);
  assert.equal(sh(b[2].inline), 'after');
  assert.equal(tokenize('```never closed')[0].type, 'text');
  const q = tokenize('> one\n> **two**\nplain');
  assert.deepEqual(q.map((x) => x.type), ['quote', 'text']);
  assert.equal(sh(q[0].inline), 'one\nb(two)');
  assert.equal(tokenize('a > b')[0].type, 'text');
  assert.equal(tokenize('>no space')[0].type, 'text');
  assert.deepEqual(tokenize(''), []);
});

test('plainText strips markers', () => {
  assert.equal(plainText('**hi** `there` ~~x~~ https://a.co'), 'hi there x https://a.co');
  assert.equal(plainText('> q\n```\ncode\n```'), 'q\ncode');
});

test('performance: pathological and very long input stays linear', () => {
  const cases = [
    '*'.repeat(200000), '`'.repeat(100001), '*a '.repeat(100000), '_a'.repeat(100000), '**a_'.repeat(50000),
    '`a '.repeat(100000), '~~a*'.repeat(50000), 'http://a.co/'.repeat(20000), '\\'.repeat(200000), 'x'.repeat(1000000),
    '> a\n'.repeat(50000), '```a\n'.repeat(50000), '*_~'.repeat(100000), '(*a)'.repeat(80000),
  ];
  for (const c of cases) {
    const t0 = performance.now();
    tokenize(c);
    assert.ok(performance.now() - t0 < 1500, 'slow on ' + c.slice(0, 12));
  }
});

test('nesting depth is bounded', () => {
  const deep = '*_~~'.repeat(200) + 'x';
  const depth = (ts) => 1 + Math.max(0, ...ts.map((t) => (t.c ? depth(t.c) : 0)));
  assert.ok(depth(inline(deep)) < 20);
});

test('mentionAt follows the server rule', () => {
  const names = new Set(['bob', 'bobby', 'ann.lee']);
  assert.deepEqual(mentionAt('hi @bob', 3, names), { name: 'bob', length: 4 });
  assert.deepEqual(mentionAt('@bobby!', 0, names), { name: 'bobby', length: 6 });
  assert.deepEqual(mentionAt('@bob.', 0, names), { name: 'bob', length: 4 });
  assert.equal(mentionAt('@bob_x', 0, names), null);
  assert.equal(mentionAt('mail@bob', 4, names), null);
  assert.equal(mentionAt('_@bob', 1, names), null);
  assert.deepEqual(mentionAt('@Ann.Lee,', 0, names), { name: 'ann.lee', length: 8 });
  assert.equal(mentionAt('@bobé', 0, names), null);
  assert.equal(mentionAt('@ann', 0, names), null);
});

test('autocomplete helpers', () => {
  assert.deepEqual(mentionQuery('hi @bo', 6), { start: 3, query: 'bo' });
  assert.deepEqual(mentionQuery('@', 1), { start: 0, query: '' });
  assert.equal(mentionQuery('a@bo', 4), null);
  assert.equal(mentionQuery('hi @bo there', 12), null);
  const users = [{ username: 'zed' }, { username: 'bob' }, { username: 'abbot' }, { username: 'Bobby' }];
  assert.deepEqual(rankCandidates('bo', users).map((u) => u.username), ['bob', 'Bobby', 'abbot']);
  assert.equal(rankCandidates('', users, undefined, 2).length, 2);
  assert.deepEqual(insertMention('hi @bo', 3, 6, 'bob'), { value: 'hi @bob ', caret: 8 });
  assert.deepEqual(insertMention('hi @bo there', 3, 6, 'bob'), { value: 'hi @bob there', caret: 8 });
});

test('shouldNotify', () => {
  const me = { id: '1' };
  const base = { me, hidden: true, currentChannelId: 'c' };
  const msg = (o) => ({ author: { id: '2' }, channel_id: 'c', guild_id: 'g', mentions: [], ...o });
  assert.equal(shouldNotify({ ...base, message: msg({ mentions: ['1'] }) }), true);
  assert.equal(shouldNotify({ ...base, message: msg({}) }), false);
  assert.equal(shouldNotify({ ...base, message: msg({ guild_id: null }) }), true);
  assert.equal(shouldNotify({ ...base, hidden: false, message: msg({ mentions: ['1'] }) }), false);
  assert.equal(shouldNotify({ ...base, hidden: false, message: msg({ mentions: ['1'], channel_id: 'd' }) }), true);
  assert.equal(shouldNotify({ ...base, message: msg({ author: me, mentions: ['1'] }) }), false);
});

test('C11: text next to code blocks and quotes carries no boundary newline', async () => {
  const { tokenize } = await import('../../../client/features/richtext.js');
  const flat = (b) => b.inline.map((t) => t.v).join('');
  const a = tokenize('before\n```\ncode\n```\nafter');
  assert.deepEqual(a.map((b) => b.type), ['text', 'code', 'text']);
  assert.equal(flat(a[0]), 'before');
  assert.equal(flat(a[2]), 'after');
  const q = tokenize('> quoted\n\nafter\nline two');
  assert.equal(flat(q[1]), 'after\nline two');
  assert.equal(tokenize('a\nb').length, 1);
});
