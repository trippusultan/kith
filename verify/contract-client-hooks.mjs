// Contract check (client seams, FEATURES.md section 2.2). Exercises client/hooks.js in Node with fake node factories,
// and checks app.js / index wiring statically (the DOM behaviour is covered by the browser test).
import fs from 'node:fs';
import { assert } from './lib.mjs';

const { createHooks } = await import(new URL('../client/hooks.js', import.meta.url));
const textNode = (s) => ({ text: s });
const h = (tag, attrs, ...children) => ({ tag, attrs: attrs || {}, children: children.flat().filter((c) => c != null && c !== false) });
const hooks = createHooks({ textNode, h });

// events
const got = [];
const off = hooks.on('dispatch', (t, d) => got.push([t, d]));
hooks.emit('dispatch', 'X', 1); off(); hooks.emit('dispatch', 'Y', 2);
assert.deepEqual(got, [['X', 1]], 'on/emit/unsubscribe');

// services
assert.equal(hooks.use('openDM'), undefined);
const fn = () => 'dm'; hooks.provide('openDM', fn); assert.equal(hooks.use('openDM'), fn);

// text rendering: default renderer = applyInlineRules
assert.deepEqual(hooks.renderText('plain words', {}), [{ text: 'plain words' }]);
hooks.addInlineRule({ id: 'shout', pattern: /!(\w+)!/g, render: (m) => h('b', null, m[1]) });
hooks.addInlineRule({ id: 'tag', pattern: /#(\w+)/g, render: (m) => (m[1] === 'skip' ? null : h('i', null, m[1])) });
// adjacent text nodes are merged before comparing, so either splitting style passes
const merge = (nodes) => nodes.reduce((out, n) => (n.text !== undefined && out.at(-1)?.text !== undefined ? (out[out.length - 1] = { text: out.at(-1).text + n.text }, out) : (out.push(n), out)), []);
assert.deepEqual(merge(hooks.renderText('a !b! c #d e #skip f', {})), [
  { text: 'a ' }, { tag: 'b', attrs: {}, children: ['b'] }, { text: ' c ' }, { tag: 'i', attrs: {}, children: ['d'] }, { text: ' e #skip f' },
], 'inline rules split plain text; a null render keeps the text');
assert.deepEqual(merge(hooks.applyInlineRules('x !y!', {})), [{ text: 'x ' }, { tag: 'b', attrs: {}, children: ['y'] }]);
hooks.setTextRenderer((text, ctx) => [h('p', null, ...hooks.applyInlineRules(text.toUpperCase(), ctx))]);
const custom = hooks.renderText('hi !there!', {});
assert.equal(custom.length, 1); assert.equal(custom[0].tag, 'p');

// display names, name colours, permissions
assert.equal(hooks.displayName({ id: '1', username: 'ann' }, {}), 'ann');
hooks.setDisplayName((u) => (u.id === '1' ? 'Ann Lee' : u.username));
assert.equal(hooks.displayName({ id: '1', username: 'ann' }, {}), 'Ann Lee');
assert.equal(hooks.nameColor({ id: '1' }, {}), null);
hooks.setNameColor(() => '#abcdef'); assert.equal(hooks.nameColor({ id: '1' }, {}), '#abcdef');
const guild = { id: 'g', owner_id: 'o' };
assert.equal(hooks.can('manage_channels', guild, 'o'), true); assert.equal(hooks.can('manage_channels', guild, 'x'), false);
hooks.setPermissionResolver((perm, g, uid) => uid === 'x' && perm === 'kick_members');
assert.equal(hooks.can('kick_members', guild, 'x'), true); assert.equal(hooks.can('manage_channels', guild, 'x'), false);

// send transforms run in order, may be async, and build the body
hooks.addSendTransform((d) => ({ ...d, body: { ...d.body, a: 1 } }));
hooks.addSendTransform(async (d) => { await new Promise((r) => setTimeout(r, 5)); return { ...d, content: d.content + '!', body: { ...d.body, b: d.body.a + 1 } }; });
assert.deepEqual(await hooks.runSendTransforms({ content: 'hey', body: {} }), { content: 'hey!', body: { a: 1, b: 2 } });

// registries: add returns remover, list keeps order
for (const kind of ['MessageDecorator', 'MessageAction', 'HeaderAction', 'HeaderDecorator', 'MemberDecorator', 'MemberAction', 'GuildMenuItem', 'ChannelMenuItem', 'UserMenuItem', 'ComposerAction']) {
  const add = hooks['add' + kind]; const list = hooks['list' + kind + 's'] || hooks['list' + kind];
  assert.equal(typeof add, 'function', 'add' + kind); assert.equal(typeof list, 'function', 'list' + kind + '(s)');
  const one = { id: kind + '1' }; const two = { id: kind + '2' };
  const rm1 = add(one); add(two);
  assert.deepEqual(list().map((x) => x.id ?? x), [one.id, two.id], kind + ' order');
  rm1(); assert.deepEqual(list().map((x) => x.id ?? x), [two.id], kind + ' remove');
}
const vr = () => 'voice'; hooks.addChannelRenderer('voice', vr);
assert.equal(hooks.channelRenderer('voice'), vr); assert.equal(hooks.channelRenderer('text'), undefined);
const view = { railItem: { label: 'Direct messages' }, renderSide() {}, title: () => 'DMs' };
hooks.registerView('@me', view); assert.equal(hooks.view('@me'), view); assert.equal(hooks.view('nope'), undefined);

// wiring: app.js builds app from hooks, loads features.json, and exposes the documented members
const app = fs.readFileSync(new URL('../client/app.js', import.meta.url), 'utf8');
assert.match(app, /from ['"]\.\/hooks\.js['"]/, 'app.js imports hooks.js');
assert.match(app, /features\.json/, 'app.js loads /features.json');
assert.match(app, /import\(\s*[`'"][^`'"]*features\//, 'app.js imports feature modules dynamically');
for (const member of ['state', 'request', 'authFetch', 'selectChannel', 'selectGuild', 'upsertChannel', 'removeChannel', 'upsertGuild', 'removeGuild', 'upsertMessage', 'rerender', 'openPanel', 'closePanel', 'dialog', 'confirm', 'menu', 'toast', 'loadStyle', 'addIcon', 'composer']) {
  assert.match(app, new RegExp('\\b' + member + '\\b'), 'app exposes ' + member);
}
assert.ok(fs.existsSync(new URL('../client/features/', import.meta.url)), 'client/features/ exists');

console.log('client hooks contract passed');
