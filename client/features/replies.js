// Replies: a reply bar above the composer, a send transform adding reply_to_id, and a quoted line above replies (FEATURES.md 3.7).

/** One-line preview of a message's text for the reply bar and quote. */
export const preview = (content, max = 120) => {
  const flat = String(content ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
};

/** Returns the send body with reply_to_id added when a reply is pending for that channel. */
export function withReply(body, pending, channelId) {
  return pending && pending.channelId === channelId ? { ...body, reply_to_id: pending.id } : body;
}

export function install(app) {
  app.loadStyle('features/replies.css');
  const { h } = app;
  app.addIcon('reply', 'M9 14L4 9l5-5M4 9h10a6 6 0 0 1 6 6v3');

  let pending = null; // { id, channelId, name, text }
  const bar = h('div', { class: 'reply-bar' });

  const renderBar = () => {
    if (!pending) { bar.remove(); bar.replaceChildren(); return; } // out of the tray when idle so the tray stays :empty
    bar.replaceChildren(
      h('span', { class: 'reply-bar-text' }, 'Replying to ', h('strong', null, pending.name), pending.text ? ': ' + pending.text : ''),
      h('button', { class: 'icon-btn', type: 'button', title: 'Cancel reply', 'aria-label': 'Cancel reply', onclick: () => { clear(); app.composer.focus(); } }, app.icon('close')),
    );
    if (!bar.isConnected) app.composer.tray.append(bar);
  };
  function clear() { pending = null; renderBar(); }

  app.addMessageAction({
    id: 'reply', icon: 'reply', label: 'Reply',
    when: (message, ctx) => !!message && ctx?.channel?.type !== 'voice',
    run: (message, ctx) => {
      pending = { id: message.id, channelId: message.channel_id, name: app.displayName(message.author, { guild: ctx.guild, channel: ctx.channel }), text: preview(message.content, 80) };
      renderBar();
      app.composer.focus();
    },
  });

  app.addSendTransform((draft) => {
    if (pending) draft.body = withReply(draft.body || {}, pending, draft.channelId ?? app.state.channelId);
    return draft;
  });

  app.composer.input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pending && !e.defaultPrevented) { e.preventDefault(); clear(); }
  });

  app.addMessageDecorator((message, { before }, ctx) => {
    const quote = message.reply_to;
    if (!quote) return;
    if (quote.deleted) {
      before.append(h('div', { class: 'reply-quote deleted' }, h('span', { class: 'reply-mark', 'aria-hidden': 'true' }, app.icon('reply')), 'The original message was deleted.'));
      return;
    }
    const author = quote.author ? app.displayName(quote.author, { guild: ctx.guild, channel: ctx.channel }) : 'Someone';
    before.append(h('button', {
      class: 'reply-quote', type: 'button', title: 'Show the original message',
      onclick: () => { if (!app.scrollToMessage(quote.id)) app.selectChannel(message.channel_id, { around: quote.id }); },
    }, h('span', { class: 'reply-mark', 'aria-hidden': 'true' }, app.icon('reply')), h('strong', null, author), ' ', h('span', { class: 'reply-snippet' }, preview(quote.content))));
  });

  app.on('message-sent', clear);
  app.on('dispatch', (t, d) => { if (t === 'MESSAGE_DELETE' && pending && d?.id === pending.id) clear(); });
  app.on('logout', clear);
  app.on('channel-selected', clear);
}
