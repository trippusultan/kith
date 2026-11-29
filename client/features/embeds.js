// Link-preview cards under messages (FEATURES.md 3.4). Text only; the server never sends remote images.

// Returns the href when it is a plain http(s) URL, else null (never render a javascript: link).
export function safeHref(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch { return null; }
}

// Pure model of one card, or null when nothing renderable.
export function cardModel(e) {
  if (!e || typeof e !== 'object') return null;
  const str = (v) => (typeof v === 'string' && v.trim() ? v : null);
  const href = safeHref(e.url);
  const title = str(e.title);
  const description = str(e.description);
  if (!href || (!title && !description)) return null;
  return { href, title: title ?? href, description, site: str(e.site_name) };
}

export function install(app) {
  app.loadStyle('features/embeds.css');
  app.addMessageDecorator((m, { after }) => {
    if (!Array.isArray(m.embeds)) return;
    for (const e of m.embeds) {
      const c = cardModel(e);
      if (!c) continue;
      after.append(app.h('div', { class: 'embed-card' },
        c.site && app.h('div', { class: 'embed-site' }, c.site),
        app.h('a', { class: 'embed-title', href: c.href, target: '_blank', rel: 'noopener noreferrer' }, c.title),
        c.description && app.h('div', { class: 'embed-desc' }, c.description)));
    }
  });
}
