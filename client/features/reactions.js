// Reaction chips under messages and an "Add reaction" picker (FEATURES.md 3.7).

// About forty common emoji, each exactly one grapheme the server accepts.
export const PICKER_EMOJI = [
  '\u{1F44D}', '\u{1F44E}', '❤️', '\u{1F602}', '\u{1F62E}', '\u{1F622}', '\u{1F621}', '\u{1F389}',
  '\u{1F64F}', '\u{1F44F}', '\u{1F525}', '✨', '\u{1F4AF}', '\u{1F440}', '\u{1F914}', '\u{1F60D}',
  '\u{1F60A}', '\u{1F605}', '\u{1F973}', '\u{1F60E}', '\u{1F64C}', '\u{1F4AA}', '\u{1F62D}', '\u{1F91D}',
  '✅', '❌', '\u{1F480}', '\u{1F923}', '\u{1F634}', '\u{1F92F}', '\u{1F97A}', '\u{1F62C}',
  '\u{1F609}', '\u{1F642}', '\u{1F680}', '☕', '\u{1F31F}', '\u{1F494}', '\u{1F648}', '\u{1F44C}',
];

const SHOWN_NAMES = 10;

/** REST path of one reaction (the emoji is URL-encoded). */
export const reactionPath = (channelId, messageId, emoji) =>
  `/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}`;

/** True when `userId` is among the reactors. */
export const reactedBy = (reaction, userId) => !!reaction && Array.isArray(reaction.user_ids) && reaction.user_ids.includes(userId);

/** Chip tooltip: who reacted, by display name (first ten, then a count). */
export function chipTitle(reaction, nameOf) {
  const ids = Array.isArray(reaction?.user_ids) ? reaction.user_ids : [];
  const names = ids.slice(0, SHOWN_NAMES).map((id) => nameOf(id));
  const more = ids.length - names.length;
  return `${names.join(', ')}${more > 0 ? ` and ${more} more` : ''} reacted with ${reaction?.emoji ?? ''}`.trim();
}

/** Wraps `fn` so an event listener never passes its Event along as an argument. */
export const noArgs = (fn) => () => fn();

export function install(app) {
  app.loadStyle('features/reactions.css');
  const { h } = app;
  app.addIcon('smile', 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8.5 14a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01');

  const fail = (e) => { if (!e || !e.toasted) app.toast((e && e.message) || 'Could not update the reaction.'); };
  const toggle = (message, emoji, on) =>
    app.request(on ? 'DELETE' : 'PUT', reactionPath(message.channel_id, message.id, emoji)).catch(fail);

  const userFinder = (ctx) => {
    const guild = ctx.guild || null;
    const channel = ctx.channel || null;
    return (id) => {
      const user = guild?.members?.find((m) => m.user.id === id)?.user
        || channel?.recipients?.find?.((u) => u.id === id)
        || (app.state.me && app.state.me.id === id ? app.state.me : null);
      return user ? app.displayName(user, { guild, channel }) : 'Someone';
    };
  };

  /* ---- chips ---- */
  app.addMessageDecorator((message, { after }, ctx) => {
    if (!Array.isArray(message.reactions) || !message.reactions.length) return;
    const me = app.state.me?.id;
    const nameOf = userFinder(ctx);
    const row = h('div', { class: 'rx-row' });
    for (const reaction of message.reactions) {
      const mine = reactedBy(reaction, me);
      let busy = false;
      row.append(h('button', {
        class: 'rx-chip' + (mine ? ' mine' : ''), type: 'button', title: chipTitle(reaction, nameOf),
        'aria-pressed': mine ? 'true' : 'false',
        'aria-label': `${reaction.emoji} ${reaction.count}, ${mine ? 'remove your reaction' : 'add your reaction'}`,
        onclick: () => {
          if (busy) return;
          busy = true;
          toggle(message, reaction.emoji, mine).finally(() => { busy = false; });
        },
      }, h('span', { class: 'rx-emoji', 'aria-hidden': 'true' }, reaction.emoji), h('span', { class: 'rx-count' }, String(reaction.count))));
    }
    after.append(row);
  });

  /* ---- picker ---- */
  let picker = null;
  const closePicker = (restoreFocus = false) => {
    if (!picker) return;
    const { el, anchor, off } = picker;
    picker = null;
    for (const fn of off) fn();
    el.remove();
    if (restoreFocus && anchor?.isConnected) anchor.focus();
  };

  function openPicker(message, anchor) {
    closePicker();
    const mine = new Set((message.reactions || []).filter((r) => reactedBy(r, app.state.me?.id)).map((r) => r.emoji));
    const cells = PICKER_EMOJI.map((emoji) => h('button', {
      class: 'rx-pick' + (mine.has(emoji) ? ' mine' : ''), type: 'button', role: 'menuitem', 'aria-label': emoji,
      onclick: () => { closePicker(true); toggle(message, emoji, mine.has(emoji)); },
    }, emoji));
    const el = h('div', { class: 'rx-picker', role: 'menu', 'aria-label': 'Add reaction' }, cells);
    document.body.append(el);
    // Place beside the button, flipping above when there is no room below, and keep it inside the viewport.
    const a = anchor.getBoundingClientRect();
    const w = el.offsetWidth;
    const hgt = el.offsetHeight;
    const top = a.bottom + 6 + hgt > innerHeight ? Math.max(8, a.top - hgt - 6) : a.bottom + 6;
    el.style.top = `${top}px`;
    el.style.left = `${Math.max(8, Math.min(a.right - w, innerWidth - w - 8))}px`;

    const cols = Math.max(1, Math.floor(w / (cells[0]?.offsetWidth || 36)));
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePicker(true); return; }
      const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols }[e.key];
      if (!step) return;
      e.preventDefault();
      const at = cells.indexOf(document.activeElement);
      cells[Math.max(0, Math.min(cells.length - 1, (at < 0 ? 0 : at) + step))].focus();
    };
    const onDown = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) closePicker(); };
    el.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown, true);
    const onResize = noArgs(closePicker);
    addEventListener('resize', onResize);
    picker = { el, anchor, off: [() => document.removeEventListener('pointerdown', onDown, true), () => removeEventListener('resize', onResize)] };
    cells[0]?.focus();
  }

  app.addMessageAction({
    id: 'add-reaction', icon: 'smile', label: 'Add reaction',
    when: (message) => !!message && message.id != null,
    run: (message, ctx) => openPicker(message, ctx.button),
  });

  app.on('logout', () => closePicker());
  app.on('channel-selected', () => closePicker());
}
