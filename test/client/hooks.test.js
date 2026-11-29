import test from 'node:test';
import assert from 'node:assert/strict';
import { createHooks } from '../../client/hooks.js';

const textNode = (t) => ({ text: t });
const h = (tag, attrs, ...kids) => ({ tag, attrs: attrs || {}, kids });
const make = (extra = {}) => createHooks({ textNode, h, onError: () => {}, ...extra });
const el = (tag, text) => ({ tag, text });

test('events: on returns an unsubscribe, emit survives throwing and async-rejecting listeners', async () => {
  const errors = [];
  const hooks = make({ onError: (e) => errors.push(e.message) });
  const got = [];
  const off = hooks.on('x', (a, b) => got.push([a, b]));
  hooks.on('x', () => { throw new Error('boom'); });
  hooks.on('x', async () => { throw new Error('late'); });
  hooks.on('x', (a) => got.push(['after', a]));
  hooks.emit('x', 1, 2);
  await new Promise((r) => setImmediate(r));
  off();
  hooks.emit('x', 3);
  assert.deepEqual(got, [[1, 2], ['after', 1], ['after', 3]]);
  assert.deepEqual(errors.sort(), ['boom', 'boom', 'late']);
  assert.throws(() => hooks.on('x', null), TypeError);
});

test('listeners removed or added during emit do not disturb the running emit', () => {
  const hooks = make();
  const seen = [];
  const offB = hooks.on('e', () => seen.push('a'));
  hooks.on('e', () => { offB(); hooks.on('e', () => seen.push('late')); seen.push('b'); });
  hooks.emit('e');
  assert.deepEqual(seen, ['a', 'b']);
});

test('provide/use: one provider per name, remover only removes its own', () => {
  const hooks = make();
  const a = () => 1;
  const b = () => 2;
  const offA = hooks.provide('svc', a);
  hooks.provide('svc', b);
  offA();
  assert.equal(hooks.use('svc'), b);
  assert.equal(hooks.use('missing'), undefined);
});

test('inline rules: earliest match wins, ties go to the first rule, null keeps the text', () => {
  const hooks = make();
  hooks.addInlineRule({ id: 'a', pattern: /ab/g, render: () => el('A') });
  hooks.addInlineRule({ id: 'b', pattern: /abc/g, render: () => el('B') });
  hooks.addInlineRule({ id: 'c', pattern: /c+/g, render: (m) => (m[0] === 'cc' ? null : el('C')) });
  assert.deepEqual(hooks.renderText('xabcy'), [{ text: 'x' }, el('A'), el('C'), { text: 'y' }]);
  assert.deepEqual(hooks.renderText('cc'), [{ text: 'cc' }]);
  assert.deepEqual(hooks.renderText(''), []);
});

test('inline rules: a rule that declines still lets an overlapping rule match inside it', () => {
  const hooks = make();
  hooks.addInlineRule({ id: 'outer', pattern: /\[[^\]]*\]/g, render: () => null });
  hooks.addInlineRule({ id: 'inner', pattern: /#\w+/g, render: (m) => el('tag', m[0]) });
  assert.deepEqual(hooks.renderText('see [a #b c]'), [{ text: 'see [a ' }, el('tag', '#b'), { text: ' c]' }]);
});

test('inline rules: non-global patterns work, empty matches cannot loop, a throwing rule is skipped, state does not leak between calls', () => {
  const hooks = make();
  hooks.addInlineRule({ id: 'ng', pattern: /x/, render: () => el('X') });
  hooks.addInlineRule({ id: 'empty', pattern: /y*/g, render: () => el('Y') });
  hooks.addInlineRule({ id: 'bad', pattern: /z/g, render: () => { throw new Error('nope'); } });
  const once = hooks.renderText('axbxz');
  assert.deepEqual(once, [{ text: 'a' }, el('X'), { text: 'b' }, el('X'), { text: 'z' }]);
  assert.deepEqual(hooks.renderText('axbxz'), once);
});

test('inline rules: remover, validation and onChange', () => {
  const kinds = [];
  const hooks = make({ onChange: (k) => kinds.push(k) });
  const off = hooks.addInlineRule({ id: 'r', pattern: /q/g, render: () => el('Q') });
  assert.equal(hooks.renderText('q').length, 1);
  off();
  assert.deepEqual(hooks.renderText('q'), [{ text: 'q' }]);
  assert.deepEqual(kinds, ['text', 'text']);
  assert.throws(() => hooks.addInlineRule({ id: 'x', pattern: 'q', render() {} }), TypeError);
});

test('custom text renderer receives text and ctx, falls back to applyInlineRules on reset', () => {
  const hooks = make();
  hooks.addInlineRule({ id: 'a', pattern: /a/g, render: () => el('A') });
  const ctxs = [];
  const off = hooks.setTextRenderer((text, ctx) => { ctxs.push(ctx); return [el('p', text.toUpperCase()), ...hooks.applyInlineRules(text, ctx)]; });
  assert.deepEqual(hooks.renderText('ba', { k: 1 }), [el('p', 'BA'), { text: 'b' }, el('A')]);
  assert.deepEqual(ctxs, [{ k: 1 }]);
  off();
  assert.deepEqual(hooks.renderText('ba'), [{ text: 'b' }, el('A')]);
  hooks.setTextRenderer(null);
  assert.deepEqual(hooks.renderText('b'), [{ text: 'b' }]);
});

test('display name and colour: defaults, setters, falsy and throwing providers, reset functions', () => {
  const hooks = make();
  const u = { id: '1', username: 'ann' };
  assert.equal(hooks.displayName(u, {}), 'ann');
  assert.equal(hooks.displayName(null, {}), 'Someone');
  assert.equal(hooks.nameColor(u, {}), null);
  const off = hooks.setDisplayName(() => 'Ann');
  assert.equal(hooks.displayName(u, {}), 'Ann');
  hooks.setDisplayName(() => '');
  assert.equal(hooks.displayName(u, {}), 'ann');
  hooks.setDisplayName(() => { throw new Error('x'); });
  assert.equal(hooks.displayName(u, {}), 'ann');
  off(); // not the current provider any more: no effect
  hooks.setNameColor((user, g) => (g ? '#123456' : undefined));
  assert.equal(hooks.nameColor(u, { id: 'g' }), '#123456');
  assert.equal(hooks.nameColor(u, null), null);
});

test('permissions: default is owner-only, resolver replaces it, no guild means no permission', () => {
  const hooks = make();
  const g = { id: 'g', owner_id: 'o' };
  assert.equal(hooks.can('manage_guild', g, 'o'), true);
  assert.equal(hooks.can('manage_guild', g, 'x'), false);
  assert.equal(hooks.can('manage_guild', null, 'o'), false);
  const off = hooks.setPermissionResolver((perm, guild, uid) => uid === 'x' && perm === 'kick_members');
  assert.equal(hooks.can('kick_members', g, 'x'), true);
  assert.equal(hooks.can('kick_members', g, 'o'), false);
  off();
  assert.equal(hooks.can('manage_guild', g, 'o'), true);
  hooks.setPermissionResolver(() => { throw new Error('x'); });
  assert.equal(hooks.can('manage_guild', g, 'o'), false);
});

test('send transforms run in order, may be async, may return nothing, and errors abort', async () => {
  const hooks = make();
  const order = [];
  hooks.addSendTransform((d) => { order.push(1); return { ...d, body: { a: 1 } }; });
  const off = hooks.addSendTransform(async (d) => { await new Promise((r) => setTimeout(r, 2)); order.push(2); d.content += '!'; });
  assert.deepEqual(await hooks.runSendTransforms({ content: 'hi', body: {} }), { content: 'hi!', body: { a: 1 } });
  off();
  hooks.addSendTransform(() => { throw new Error('upload failed'); });
  await assert.rejects(hooks.runSendTransforms({ content: 'x', body: {} }), /upload failed/);
  assert.deepEqual(order, [1, 2, 1]);
});

test('every list registry: add/list/remove, order, fresh copies, onChange kinds', () => {
  const kinds = [];
  const hooks = make({ onChange: (k) => kinds.push(k) });
  const names = ['MessageDecorator', 'MessageAction', 'HeaderAction', 'HeaderDecorator', 'MemberDecorator', 'MemberAction', 'GuildMenuItem', 'ChannelMenuItem', 'UserMenuItem', 'ComposerAction'];
  for (const k of names) {
    const a = { id: k + 'a' };
    const b = { id: k + 'b' };
    const offA = hooks['add' + k](a);
    hooks['add' + k](b);
    const list = hooks['list' + k + 's']();
    assert.deepEqual(list, [a, b]);
    list.pop();
    assert.equal(hooks['list' + k + 's']().length, 2, 'list returns a copy');
    offA();
    offA();
    assert.deepEqual(hooks['list' + k + 's'](), [b]);
  }
  assert.equal(kinds.filter((k) => k === 'MessageAction').length, 3);
});

test('channel renderers and views are keyed and removable', () => {
  const hooks = make();
  const r1 = () => 1;
  const r2 = () => 2;
  const off1 = hooks.addChannelRenderer('voice', r1);
  hooks.addChannelRenderer('voice', r2);
  off1();
  assert.equal(hooks.channelRenderer('voice'), r2);
  assert.equal(hooks.channelRenderer('text'), undefined);
  const view = { railItem: { label: 'DMs' } };
  const off = hooks.registerView('@me', view);
  hooks.registerView('other', {});
  assert.equal(hooks.view('@me'), view);
  assert.deepEqual(hooks.listViews().map((v) => v.id), ['@me', 'other']);
  off();
  assert.equal(hooks.view('@me'), undefined);
});

test('onChange errors never escape a registration', () => {
  const errors = [];
  const hooks = make({ onChange: () => { throw new Error('ui'); }, onError: (e) => errors.push(e.message) });
  hooks.addMessageAction({ id: 'x' });
  assert.deepEqual(errors, ['ui']);
});

test('avatarUrl: null by default, set/unset, a throwing provider is reported and ignored', () => {
  const errors = [];
  const hooks = make({ onError: (e) => errors.push(e.message) });
  const user = { id: '1', username: 'a' };
  assert.equal(hooks.avatarUrl(user), null);
  const off = hooks.setAvatarUrl((u) => `/api/profile-media/${u.id}`);
  assert.equal(hooks.avatarUrl(user), '/api/profile-media/1');
  off();
  assert.equal(hooks.avatarUrl(user), null);
  hooks.setAvatarUrl(() => { throw new Error('bad'); });
  assert.equal(hooks.avatarUrl(user), null);
  assert.deepEqual(errors, ['bad']);
  hooks.setAvatarUrl(() => '');
  assert.equal(hooks.avatarUrl(user), null, 'an empty answer is null');
});
