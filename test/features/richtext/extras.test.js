import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, inline, plainText, linkInfo, everyoneAt, mentionables, applyRolePicks, mentionsMe, shouldNotify } from '../../../client/features/richtext.js';
import { hasEveryone, roleTokens } from '../../../server/features/mentions.js';

// FEATURES.md 3.15.12 extras: spoilers, headings, lists, masked links, small text, everyone and role mentions.
const sh = (tokens) => tokens.map((t) => (t.t === 'text' ? t.v : t.t === 'code' ? '`' + t.v + '`' : t.t === 'link' ? '<' + t.v + '>' : t.t === 'mlink' ? '[' + t.v + '](' + t.href + ')' : t.t + '(' + sh(t.c) + ')')).join('');

test('spoilers', () => {
  assert.equal(sh(inline('a ||secret|| b')), 'a sp(secret) b');
  assert.equal(sh(inline('||**bold** and `code`||')), 'sp(b(bold) and `code`)');
  assert.equal(sh(inline('||open')), '||open');
  assert.equal(sh(inline('a | b || c')), 'a | b || c');
  assert.equal(sh(inline('\\||no||')), '||no||'); // the escaped bar is literal, so the rest cannot open a spoiler
  assert.equal(plainText('hi ||secret|| there'), 'hi (spoiler) there');
});

test('headings, small text and lists', () => {
  const b = tokenize('# Big\n## Mid\n### Small\n#### four\n#nospace\n-# tiny');
  assert.deepEqual(b.map((x) => x.type + (x.level || '')), ['heading1', 'heading2', 'heading3', 'text', 'small']);
  assert.equal(sh(b[3].inline), '#### four\n#nospace');
  const l = tokenize('intro\n- a\n- **b**\n1. one\n2. two\n3. three\nafter');
  assert.deepEqual(l.map((x) => x.type), ['text', 'list', 'list', 'text']);
  assert.equal(l[1].ordered, false);
  assert.deepEqual(l[1].items.map(sh), ['a', 'b(b)']);
  assert.equal(l[2].ordered, true);
  assert.equal(l[2].start, 1);
  assert.equal(tokenize('3. x\n4. y')[0].start, 3);
  assert.equal(tokenize('-text')[0].type, 'text');
  assert.equal(tokenize('\\# not a heading')[0].type, 'text');
  assert.equal(sh(tokenize('\\# not a heading')[0].inline), '# not a heading');
  assert.equal(plainText('# Title\n- a\n- b'), 'Title\na\nb');
  assert.equal(plainText('-# tiny'), 'tiny');
});

test('masked links', () => {
  assert.equal(sh(inline('see [the docs](https://example.com/a) now')), 'see [the docs](https://example.com/a) now');
  assert.equal(sh(inline('[x](https://en.wikipedia.org/wiki/A_(b))')), '[x](https://en.wikipedia.org/wiki/A_(b))');
  assert.equal(sh(inline('**[x](https://a.co)**')), 'b([x](https://a.co))');
  for (const bad of ['[x](javascript:alert(1))', '[x](ftp://a.co)', '[x](/relative)', '[](https://a.co)', '[x](https://a.co', '[x] (https://a.co)', '[x](https://u:p@a.co)', '[x](https://a.co b)']) {
    assert.equal(inline(bad).some((t) => t.t === 'mlink'), false, bad);
  }
  assert.equal(plainText('[docs](https://a.co)'), 'docs');
});

test('linkInfo: real host and look-alike text', () => {
  assert.deepEqual(linkInfo('docs', 'https://example.com/x'), { host: 'example.com', shown: '', confirm: false });
  assert.equal(linkInfo('example.com', 'https://example.com/x').confirm, false);
  assert.equal(linkInfo('https://www.example.com/a', 'https://example.com/b').confirm, false);
  const bad = linkInfo('paypal.com', 'https://evil.example/login');
  assert.equal(bad.confirm, true);
  assert.equal(bad.host, 'evil.example');
  assert.equal(bad.shown, 'paypal.com');
  assert.equal(linkInfo('https://paypal.com/login', 'http://evil.example').confirm, true);
  assert.equal(linkInfo('v1.2 notes', 'https://evil.example').confirm, false);
});

test('performance: extras stay linear', () => {
  const cases = ['||a '.repeat(100000), '||'.repeat(100000), '[a](x'.repeat(50000), '['.repeat(200000), '[a'.repeat(100000), '[a](' + 'x'.repeat(500000),
    '# a\n'.repeat(50000), '- a\n'.repeat(50000), '1. a\n'.repeat(50000), '-# a\n'.repeat(50000), '[a]('.repeat(60000), '[' + 'a'.repeat(500000), '|'.repeat(200001)];
  for (const c of cases) {
    const t0 = performance.now();
    tokenize(c);
    assert.ok(performance.now() - t0 < 1500, 'slow on ' + c.slice(0, 12));
  }
});

test('everyoneAt and mentionsMe', () => {
  assert.deepEqual(everyoneAt('hi @everyone!', 3), { name: 'everyone', length: 9 });
  assert.deepEqual(everyoneAt('@HERE', 0), { name: 'here', length: 5 });
  assert.equal(everyoneAt('@everyoneelse', 0), null);
  assert.equal(everyoneAt('a@everyone', 1), null);
  const base = { author: { id: '2' }, mentions: [], mention_roles: [], mention_everyone: false };
  assert.equal(mentionsMe({ ...base, mention_everyone: true }, '1'), true);
  assert.equal(mentionsMe({ ...base, mention_everyone: true, author: { id: '1' } }, '1'), false);
  assert.equal(mentionsMe({ ...base, mention_roles: ['r1'] }, '1', ['r1']), true);
  assert.equal(mentionsMe({ ...base, mention_roles: ['r1'] }, '1', ['r2']), false);
  assert.equal(mentionsMe({ ...base, mentions: ['1'] }, '1'), true);
  assert.equal(mentionsMe({ ...base }, '1'), false);
});

test('mentionables and applyRolePicks', () => {
  const users = [{ username: 'every' }, { username: 'bob' }];
  const roles = [{ id: 'r1', name: 'Mods' }, { id: 'r2', name: 'Raiders' }, { id: 'r3', name: 'Mod squad' }];
  assert.deepEqual(mentionables('', { users, roles, everyone: false }).map((x) => x.kind), ['user', 'user', 'role', 'role', 'role']);
  assert.deepEqual(mentionables('e', { users, roles, everyone: true }).slice(0, 2).map((x) => x.text), ['everyone', 'every']);
  assert.deepEqual(mentionables('here', { everyone: true }).map((x) => x.text), ['here']);
  assert.deepEqual(mentionables('mod', { roles }).map((x) => x.text), ['Mod squad', 'Mods']);
  assert.equal(mentionables('', { users: Array.from({ length: 30 }, (_, i) => ({ username: 'u' + i })), roles, everyone: true }).length, 8);
  const picks = new Map([['mods', 'r1'], ['mod squad', 'r3']]);
  assert.equal(applyRolePicks('hi @Mods and @mod squad, @Modsx @mods2 a@mods', picks), 'hi <@&r1> and <@&r3>, @Modsx @mods2 a@mods');
  assert.equal(applyRolePicks('x', new Map()), 'x');
  assert.equal(applyRolePicks('@a.b', new Map([['a.b', 'r9']])), '<@&r9>');
});

test('shouldNotify: broadcasts, roles, muted and levels', () => {
  const me = { id: '1' };
  const base = { me, hidden: true, currentChannelId: 'c' };
  const msg = (o) => ({ author: { id: '2' }, channel_id: 'c', guild_id: 'g', mentions: [], mention_roles: [], mention_everyone: false, ...o });
  assert.equal(shouldNotify({ ...base, message: msg({ mention_everyone: true }) }), true);
  assert.equal(shouldNotify({ ...base, message: msg({ mention_roles: ['r'] }), myRoleIds: ['r'] }), true);
  assert.equal(shouldNotify({ ...base, message: msg({ mention_roles: ['r'] }), myRoleIds: [] }), false);
  assert.equal(shouldNotify({ ...base, message: msg({ mention_everyone: true }), muted: true }), false);
  assert.equal(shouldNotify({ ...base, message: msg({ mentions: ['1'] }), level: 'none' }), false);
  assert.equal(shouldNotify({ ...base, message: msg({ mentions: ['1'] }), level: 'mentions' }), true);
  assert.equal(shouldNotify({ ...base, message: msg({ guild_id: null }), level: 'none' }), false);
});

test('server: hasEveryone and roleTokens', () => {
  assert.equal(hasEveryone('hey @everyone!'), true);
  assert.equal(hasEveryone('@HERE'), true);
  assert.equal(hasEveryone('a@everyone'), false);
  assert.equal(hasEveryone('@everyones'), false);
  assert.equal(hasEveryone('@here_'), false);
  assert.equal(hasEveryone(null), false);
  assert.deepEqual(roleTokens('<@&a1> <@&b2> <@&a1> <@&> <@&x y>'), ['a1', 'b2']);
  assert.deepEqual(roleTokens('none'), []);
  assert.equal(roleTokens('<@&r>'.repeat(5000)).length, 1);
  assert.equal(roleTokens(Array.from({ length: 100 }, (_, i) => `<@&r${i}>`).join('')).length, 25);
  const t0 = performance.now();
  hasEveryone('@'.repeat(500000));
  roleTokens('<@&'.repeat(200000));
  assert.ok(performance.now() - t0 < 2000);
});
