import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseKeyword, indexOfTerm, removeAllowed, matchKeywords, linkHosts, normalizeHost, hostAllowed, matchLinks,
  countMentions, ruleMatches, parseActions, parseRule,
} from '../../../server/features/automod.js';

test('parseKeyword: stars at either end mean substring, the rest is literal and lowercased', () => {
  assert.deepEqual(parseKeyword('Word'), { term: 'word', substring: false });
  assert.deepEqual(parseKeyword('spam*'), { term: 'spam', substring: true });
  assert.deepEqual(parseKeyword('*cuss'), { term: 'cuss', substring: true });
  assert.deepEqual(parseKeyword('**x**'), { term: 'x', substring: true });
  assert.deepEqual(parseKeyword('a*b'), { term: 'a*b', substring: false });
  assert.equal(parseKeyword('*'), null);
  assert.equal(parseKeyword('   '), null);
  assert.equal(parseKeyword(5), null);
});

test('whole-word matching respects letters, digits, underscores and astral letters', () => {
  const m = (c, k, allow) => matchKeywords(c, k, allow);
  assert.ok(m('this is a badword here', ['badword']));
  assert.ok(m('BADWORD', ['badword'])); assert.ok(m('Badword!', ['BadWord'])); assert.ok(m('x, badword.', ['badword']));
  assert.ok(!m('badwords', ['badword'])); assert.ok(!m('xbadword', ['badword'])); assert.ok(!m('_badword', ['badword']));
  assert.ok(!m('badword_x', ['badword'])); assert.ok(!m('badword1', ['badword'])); assert.ok(!m('bad word', ['badword']));
  assert.ok(!m('éabc', ['abc']), 'accented letters are letters'); assert.ok(m('é abc', ['abc']));
  assert.ok(!m('\u{1D400}abc', ['abc']), 'astral letter before the word'); assert.ok(!m('abc\u{1D400}', ['abc']));
  assert.ok(m('go c++ now', ['c++']), 'non-word keyword chars are literal');
  assert.ok(m('multi word phrase here', ['word phrase']));
});

test('substring keywords and edge input', () => {
  assert.ok(matchKeywords('what a spammer', ['spam*'])); assert.ok(matchKeywords('xspamx', ['spam*'])); assert.ok(matchKeywords('a long discussion', ['*cuss']));
  assert.ok(!matchKeywords('hello', ['spam*']));
  assert.ok(!matchKeywords('anything', ['*']), 'a bare star matches nothing');
  assert.ok(!matchKeywords('anything', []));
  assert.ok(!matchKeywords(undefined, ['x'])); assert.ok(!matchKeywords('x', undefined));
  assert.ok(!matchKeywords('x', [null, 7, '']), 'odd stored data is skipped');
  assert.ok(matchKeywords('İstanbul', ['İstanbul']), 'case folding that changes length is consistent on both sides');
});

test('keywords are never interpreted as patterns', () => {
  for (const k of ['.*', '(a+)+$', '[a-z]+', 'a|b', '\\d', '(', '[', '?', '+', '^', '$', '{1,2}', 'a**b']) {
    assert.doesNotThrow(() => matchKeywords('aaaa bbbb 123 (x) [y] a|b + ? ^ $ .*', [k]));
  }
  assert.ok(matchKeywords('use a|b here', ['a|b']));
  assert.ok(!matchKeywords('just letters', ['.*']));
  assert.ok(!matchKeywords('aaaa', ['(a+)+$']));
  assert.ok(matchKeywords('x .* y', ['.*']));
});

test('no catastrophic cost on hostile input', () => {
  const a = 'a'.repeat(2000);
  const kws = Array.from({ length: 50 }, (_, i) => 'a'.repeat(1 + i) + 'b');
  const t = Date.now();
  matchKeywords(a, kws, ['a', 'aa', 'aaa']);
  matchKeywords(a, ['a'.repeat(60) + '*', '*' + 'a'.repeat(59) + 'b'], []);
  matchLinks('http://'.repeat(300), []);
  countMentions('@'.repeat(2000) + '<@&'.repeat(600), new Map([['x', '1']]));
  assert.ok(Date.now() - t < 1500, 'finished quickly');
});

test('allow list removes whole words before matching', () => {
  assert.equal(removeAllowed('My CLASS is fun', ['class']), 'my   is fun');
  assert.equal(removeAllowed('classy class', ['class']), 'classy  ');
  assert.equal(removeAllowed('abc', []), 'abc');
  assert.ok(!matchKeywords('my class', ['*ass*'], ['class']));
  assert.ok(matchKeywords('class and ass', ['*ass*'], ['class']));
  assert.ok(!matchKeywords('Class and ASSIGNMENT', ['*ass*'], ['class', 'assignment']));
  assert.ok(matchKeywords('a passage', ['*ass*'], ['class']), 'a longer word is not the allowed word');
  assert.ok(!matchKeywords('new york', ['york'], ['new york']), 'multi-word allow entries');
  assert.ok(matchKeywords('york', ['york'], ['new york']));
  assert.ok(!matchKeywords('hello', ['hello'], ['hello']));
  assert.equal(removeAllowed('x', [null, 5, '  ']), 'x');
});

test('indexOfTerm', () => {
  assert.equal(indexOfTerm('abc abc', 'abc', true, 1), 4);
  assert.equal(indexOfTerm('xabc abc', 'abc', true), 5);
  assert.equal(indexOfTerm('xabc', 'abc', false), 1);
  assert.equal(indexOfTerm('abc', '', false), -1);
});

test('linkHosts extracts lowercase hosts', () => {
  assert.deepEqual(linkHosts('see https://Evil.org/x and HTTP://a.b.c:8080/p?q=1#z'), ['evil.org', 'a.b.c']);
  assert.deepEqual(linkHosts('https://user:pw@host.io/path'), ['host.io']);
  assert.deepEqual(linkHosts('(http://site.net/a), and https://x.org.'), ['site.net', 'x.org']);
  assert.deepEqual(linkHosts('https://[::1]:3000/a'), ['[::1]']);
  assert.deepEqual(linkHosts('visit example.com or www.evil.org'), []);
  assert.deepEqual(linkHosts('http://'), []);
  assert.deepEqual(linkHosts('https:/x http:x https//y'), []);
  assert.deepEqual(linkHosts('httphttp://z.io'), ['z.io']);
  assert.deepEqual(linkHosts(null), []);
});

test('hostAllowed only accepts the host itself and real subdomains', () => {
  const allow = ['example.com'];
  assert.ok(hostAllowed('example.com', allow)); assert.ok(hostAllowed('a.b.example.com', allow));
  assert.ok(!hostAllowed('notexample.com', allow)); assert.ok(!hostAllowed('example.com.evil.org', allow)); assert.ok(!hostAllowed('example.co', allow));
  assert.ok(hostAllowed('docs.site.io', ['HTTPS://Site.io/path', '*.other.io']));
  assert.ok(hostAllowed('x.other.io', ['*.other.io']));
  assert.ok(!hostAllowed('anything', ['']), 'an empty entry allows nothing');
  assert.equal(normalizeHost(' HTTPS://WWW.Foo.com:99/x '), 'www.foo.com');
});

test('matchLinks', () => {
  const allow = ['example.com'];
  assert.ok(matchLinks('see https://evil.org/x', allow)); assert.ok(matchLinks('ok https://example.com/fine and https://evil.org/bad', allow));
  assert.ok(matchLinks('https://example.com.evil.org/a', allow)); assert.ok(matchLinks('HTTPS://EVIL.ORG', allow));
  assert.ok(!matchLinks('http://example.com/a', allow)); assert.ok(!matchLinks('https://EXAMPLE.com:8080/x?y=1', allow));
  assert.ok(!matchLinks('no scheme example.com', allow)); assert.ok(!matchLinks('plain', []));
  assert.ok(matchLinks('https://anything.dev', []));
});

test('countMentions counts distinct members, everyone, here and role tokens', () => {
  const names = new Map([['bob', '1'], ['dave', '2'], ['erin', '3']]);
  assert.equal(countMentions('@bob @dave @erin hi', names), 3);
  assert.equal(countMentions('@bob @bob @BOB', names), 1);
  assert.equal(countMentions('@everyone @here', names), 2);
  assert.equal(countMentions('@everyone @everyone', names), 1);
  assert.equal(countMentions('@everyone @here @bob', names), 3);
  assert.equal(countMentions('<@&a1> <@&b-2> <@&a1> @bob', names), 3);
  assert.equal(countMentions('@nobody @ghost', names), 0);
  assert.equal(countMentions('mail me@bob.com', names), 0, 'not preceded by a word character');
  assert.equal(countMentions('a@everyone', names), 0);
  assert.equal(countMentions('no mentions', names), 0);
  assert.equal(countMentions('@bob', () => names), 1, 'lazy map');
  assert.equal(countMentions('@bob @everyone', new Map()), 1);
  assert.equal(countMentions(undefined, names), 0);
});

test('ruleMatches by trigger', () => {
  const names = new Map([['bob', '1'], ['dave', '2']]);
  assert.ok(ruleMatches({ trigger: 'keyword', keywords: ['x'], allow_list: [] }, 'an x here', names));
  assert.ok(ruleMatches({ trigger: 'links', allow_list: [] }, 'http://a.io', names));
  const ms = { trigger: 'mention_spam', mention_limit: 1 };
  assert.ok(ruleMatches(ms, '@bob @dave', names)); assert.ok(!ruleMatches(ms, '@bob', names)); assert.ok(!ruleMatches({ ...ms, mention_limit: null }, '@bob @dave', names));
  assert.ok(!ruleMatches({ trigger: 'weird' }, 'x', names)); assert.ok(!ruleMatches(null, 'x', names)); assert.ok(!ruleMatches(ms, 5, names));
});

const ok = (id) => id === 'c1';
test('parseActions', () => {
  assert.deepEqual(parseActions([{ type: 'block' }], ok), [{ type: 'block', message: '' }]);
  assert.deepEqual(parseActions([{ type: 'block', message: '  hi ' }, { type: 'alert', channel_id: 'c1' }, { type: 'timeout', seconds: 60 }], ok),
    [{ type: 'block', message: 'hi' }, { type: 'alert', channel_id: 'c1' }, { type: 'timeout', seconds: 60 }]);
  for (const bad of [[], null, 'block', [{}], [{ type: 'ban' }], [{ type: 'block', message: 3 }], [{ type: 'block', message: 'm'.repeat(151) }],
    [{ type: 'alert' }], [{ type: 'alert', channel_id: 'c2' }], [{ type: 'timeout', seconds: 59 }], [{ type: 'timeout', seconds: 604801 }],
    [{ type: 'timeout', seconds: 60.5 }], [{ type: 'timeout', seconds: '60' }], [null], Array(4).fill({ type: 'block' })]) assert.equal(parseActions(bad, ok), null, JSON.stringify(bad));
  assert.equal(parseActions([{ type: 'block', message: 'm'.repeat(150) }], ok).length, 1);
  assert.equal(parseActions([{ type: 'timeout', seconds: 604800 }], ok).length, 1);
});

test('parseRule: create requires name, trigger and actions; limits and defaults', () => {
  const base = { name: ' R ', trigger: 'keyword', actions: [{ type: 'block' }] };
  assert.deepEqual(parseRule(base, null, ok), {
    name: 'R', enabled: true, trigger: 'keyword', keywords: [], allow_list: [], mention_limit: null,
    actions: [{ type: 'block', message: '' }], exempt_roles: [], exempt_channels: [],
  });
  assert.equal(parseRule({ ...base, trigger: 'links', mention_limit: 5 }, null, ok).mention_limit, null, 'limit only for mention_spam');
  assert.equal(parseRule({ ...base, trigger: 'mention_spam', mention_limit: 50 }, null, ok).mention_limit, 50);
  for (const bad of [{ name: '' }, { name: 'x'.repeat(101) }, { name: undefined }, { trigger: 'regex' }, { trigger: undefined }, { actions: undefined },
    { enabled: 'yes' }, { keywords: 'a' }, { keywords: ['a', 3] }, { keywords: [' '] }, { keywords: Array(51).fill('k') }, { keywords: ['k'.repeat(61)] },
    { allow_list: Array(51).fill('k') }, { allow_list: [''] }, { trigger: 'mention_spam' }, { trigger: 'mention_spam', mention_limit: 0 },
    { trigger: 'mention_spam', mention_limit: 51 }, { trigger: 'mention_spam', mention_limit: 2.5 }, { exempt_roles: 'r' }, { exempt_roles: [1] },
    { exempt_channels: [''] }, { exempt_channels: Array(101).fill('c') }]) assert.equal(parseRule({ ...base, ...bad }, null, ok), null, JSON.stringify(bad));
  assert.equal(parseRule(null, null, ok), null); assert.equal(parseRule([], null, ok), null); assert.equal(parseRule('x', null, ok), null);
  assert.deepEqual(parseRule({ ...base, exempt_roles: ['a', 'a', 'b'], exempt_channels: ['ghost'] }, null, ok).exempt_roles, ['a', 'b']);
  assert.equal(parseRule({ ...base, keywords: Array(50).fill('k'.repeat(60)) }, null, ok).keywords.length, 50);
});

test('parseRule: PATCH is partial and checks cross-field rules', () => {
  const cur = { name: 'N', enabled: true, trigger: 'keyword', keywords: ['a'], allow_list: [], mention_limit: null, actions: [{ type: 'alert', channel_id: 'gone' }], exempt_roles: [], exempt_channels: [] };
  assert.equal(parseRule({ name: 'M' }, cur, ok).name, 'M');
  assert.deepEqual(parseRule({ name: 'M' }, cur, ok).actions, cur.actions, 'untouched actions are not revalidated (the channel may be gone)');
  assert.equal(parseRule({ actions: [{ type: 'alert', channel_id: 'gone' }] }, cur, ok), null, 'sent actions are');
  assert.equal(parseRule({ enabled: false }, cur, ok).enabled, false);
  assert.equal(parseRule({ trigger: 'mention_spam' }, cur, ok), null, 'switching to mention_spam needs a limit');
  assert.equal(parseRule({ trigger: 'mention_spam', mention_limit: 3 }, cur, ok).mention_limit, 3);
  const ms = { ...cur, trigger: 'mention_spam', mention_limit: 4 };
  assert.equal(parseRule({ name: 'x' }, ms, ok).mention_limit, 4); assert.equal(parseRule({ trigger: 'links' }, ms, ok).mention_limit, null);
  assert.equal(parseRule({ mention_limit: 99 }, ms, ok), null);
  assert.equal(parseRule({ name: '' }, cur, ok), null); assert.equal(parseRule({}, cur, ok).name, 'N');
});
