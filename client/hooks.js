// Plugin registry for the web client (FEATURES.md 2.2). DOM-free: node factories are injected so it runs under node:test.
// Every add<X>(item) returns a remove function; every list<X>s() returns a fresh array in registration order.

const LISTS = [
  'MessageDecorator', 'MessageAction', 'HeaderAction', 'HeaderDecorator', 'MemberDecorator', 'MemberAction',
  'GuildMenuItem', 'ChannelMenuItem', 'UserMenuItem', 'ComposerAction',
  'ChannelType', // { type, label, icon }: offered in the create-channel dialog, icon used in lists and headers (FEATURES.md 3.16.0)
];

/**
 * @param {object} o
 * @param {(text: string) => any} o.textNode  makes a text node
 * @param {Function} o.h                       element builder, handed back as `hooks.h`
 * @param {(kind: string) => void} [o.onChange]  told after any registration or setter changes what the UI should show
 * @param {(err: unknown) => void} [o.onError]   told about errors thrown by listeners and rules (default console.error)
 */
export function createHooks({ textNode, h, onChange, onError = (e) => console.error('[parley]', e) } = {}) {
  const changed = (kind) => { try { onChange?.(kind); } catch (e) { onError(e); } };
  const hooks = { h };

  /* events */
  const listeners = new Map();
  hooks.on = (event, fn) => {
    if (typeof fn !== 'function') throw new TypeError('on(event, fn): fn must be a function');
    if (!listeners.has(event)) listeners.set(event, []);
    listeners.get(event).push(fn);
    return () => {
      const list = listeners.get(event);
      const i = list ? list.indexOf(fn) : -1;
      if (i >= 0) list.splice(i, 1);
    };
  };
  hooks.emit = (event, ...args) => {
    for (const fn of (listeners.get(event) || []).slice()) {
      try {
        const r = fn(...args);
        if (r && typeof r.catch === 'function') r.catch(onError);
      } catch (e) { onError(e); }
    }
  };

  /* services */
  const services = new Map();
  hooks.provide = (name, fn) => {
    services.set(name, fn);
    return () => { if (services.get(name) === fn) services.delete(name); };
  };
  hooks.use = (name) => services.get(name);

  /* inline text rules */
  const rules = [];
  hooks.addInlineRule = (rule) => {
    if (!rule || !(rule.pattern instanceof RegExp) || typeof rule.render !== 'function') throw new TypeError('addInlineRule: { id, pattern: RegExp, render: Function } required');
    rules.push(rule);
    changed('text');
    return () => {
      const i = rules.indexOf(rule);
      if (i >= 0) { rules.splice(i, 1); changed('text'); }
    };
  };

  // Earliest match wins; ties go to the rule registered first. A rule whose render returns null leaves its match as plain
  // text, and overlapping matches of other rules may still apply inside it.
  hooks.applyInlineRules = (text, ctx) => {
    text = String(text ?? '');
    const live = rules.map((r) => ({
      r,
      re: new RegExp(r.pattern.source, r.pattern.flags.includes('g') ? r.pattern.flags : r.pattern.flags + 'g'),
      m: null, from: 0, done: false,
    }));
    const find = (x, from) => {
      x.re.lastIndex = from;
      for (let m = x.re.exec(text); m; m = x.re.exec(text)) {
        if (m[0] !== '') return m;
        x.re.lastIndex = m.index + 1;
      }
      return null;
    };
    const out = [];
    let pos = 0;
    let plain = 0;
    for (;;) {
      let best = null;
      for (const x of live) {
        if (x.done) continue;
        if (!x.m || x.m.index < pos) {
          x.m = find(x, Math.max(pos, x.from));
          if (!x.m) { x.done = true; continue; }
        }
        if (!best || x.m.index < best.m.index) best = x;
      }
      if (!best) break;
      const m = best.m;
      let node = null;
      try { node = best.r.render(m, ctx); } catch (e) { onError(e); }
      if (node == null) { best.m = null; best.from = m.index + m[0].length; continue; }
      if (m.index > plain) out.push(textNode(text.slice(plain, m.index)));
      out.push(node);
      pos = plain = m.index + m[0].length;
      best.m = null;
    }
    if (plain < text.length) out.push(textNode(text.slice(plain)));
    return out;
  };
  let renderer = hooks.applyInlineRules;
  hooks.setTextRenderer = (fn) => {
    renderer = typeof fn === 'function' ? fn : hooks.applyInlineRules;
    changed('text');
    return () => { if (renderer === fn) { renderer = hooks.applyInlineRules; changed('text'); } };
  };
  hooks.renderText = (text, ctx) => renderer(String(text ?? ''), ctx);

  /* single-provider customisation points; each setter returns a function that puts the default back */
  const single = (kind, initial) => {
    let fn = initial;
    return {
      set: (next) => { fn = next; changed(kind); return () => { if (fn === next) { fn = initial; changed(kind); } }; },
      get: () => fn,
    };
  };
  const name = single('name', null);
  hooks.setDisplayName = (fn) => name.set(typeof fn === 'function' ? fn : null);
  hooks.displayName = (user, ctx) => {
    if (!user) return 'Someone';
    let r = null;
    const fn = name.get();
    if (fn) { try { r = fn(user, ctx); } catch (e) { onError(e); } }
    return r ? String(r) : user.username;
  };
  const color = single('color', null);
  hooks.setNameColor = (fn) => color.set(typeof fn === 'function' ? fn : null);
  hooks.nameColor = (user, guild) => {
    const fn = color.get();
    if (!fn) return null;
    try { return fn(user, guild) || null; } catch (e) { onError(e); return null; }
  };
  const avatarSrc = single('avatar', null);
  hooks.setAvatarUrl = (fn) => avatarSrc.set(typeof fn === 'function' ? fn : null);
  hooks.avatarUrl = (user) => {
    const fn = avatarSrc.get();
    if (!fn) return null;
    try { return fn(user) || null; } catch (e) { onError(e); return null; }
  };
  const perm = single('perm', null);
  hooks.setPermissionResolver = (fn) => perm.set(typeof fn === 'function' ? fn : null);
  hooks.can = (permission, guild, userId) => {
    if (!guild) return false;
    const fn = perm.get();
    if (fn) { try { return !!fn(permission, guild, userId); } catch (e) { onError(e); return false; } }
    return guild.owner_id === userId;
  };

  /* send transforms */
  const transforms = [];
  hooks.addSendTransform = (fn) => {
    transforms.push(fn);
    return () => { const i = transforms.indexOf(fn); if (i >= 0) transforms.splice(i, 1); };
  };
  hooks.runSendTransforms = async (draft) => {
    let d = draft;
    for (const fn of transforms.slice()) d = (await fn(d)) ?? d;
    return d;
  };

  /* ordered lists */
  for (const kind of LISTS) {
    const items = [];
    hooks['add' + kind] = (item) => {
      items.push(item);
      changed(kind);
      return () => { const i = items.indexOf(item); if (i >= 0) { items.splice(i, 1); changed(kind); } };
    };
    hooks['list' + kind + 's'] = () => items.slice();
  }

  /* channel renderers, keyed by channel type */
  const renderers = new Map();
  hooks.addChannelRenderer = (type, fn) => {
    renderers.set(type, fn);
    changed('ChannelRenderer');
    return () => { if (renderers.get(type) === fn) { renderers.delete(type); changed('ChannelRenderer'); } };
  };
  hooks.channelRenderer = (type) => renderers.get(type);

  /* channel views, keyed by channel type: { render(container, channel, guild) -> cleanup?, composer?: boolean } replace the message list */
  const channelViews = new Map();
  hooks.addChannelView = (type, view) => {
    channelViews.set(type, view);
    changed('ChannelView');
    return () => { if (channelViews.get(type) === view) { channelViews.delete(type); changed('ChannelView'); } };
  };
  hooks.channelView = (type) => channelViews.get(type);

  /* views, keyed by id (rail buttons that replace the channel list) */
  const views = new Map();
  hooks.registerView = (id, view) => {
    views.set(id, view);
    changed('View');
    return () => { if (views.get(id) === view) { views.delete(id); changed('View'); } };
  };
  hooks.view = (id) => views.get(id);
  hooks.listViews = () => [...views].map(([id, view]) => ({ id, view }));

  return hooks;
}
