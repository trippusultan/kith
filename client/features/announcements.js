// Announcement channels (FEATURES.md 3.16.2): a channel type, "Publish" on messages, a "Published" tag,
// "Follow" in the header and a "From <guild> · #<channel>" line on crossposted copies.

export const LOCK_REASON = 'Only moderators can post in announcement channels.';

/** The composer lock reason for the open channel, or null when the viewer may post. */
export function composerReason(channel, mayPost) {
  return channel && channel.type === 'announcement' && !mayPost ? LOCK_REASON : null;
}

/** "From Newsroom · #news" for a crossposted copy; null for ordinary messages. */
export function crosspostLabel(cp) {
  if (!cp || typeof cp !== 'object') return null;
  return `From ${cp.guild_name || 'another space'} · #${cp.channel_name || 'announcements'}`;
}

/** Whether the viewer sees "Publish" on this message: unpublished, in an announcement channel, own message or a moderator. */
export function canPublish(message, channel, meId, mayModerate) {
  return !!message && !!channel && channel.type === 'announcement' && !message.published
    && !message.crosspost_from && (message.author?.id === meId || !!mayModerate);
}

/** Guilds where `can(perm, guild)` holds, as select options sorted by name. */
export function followGuilds(guilds, can) {
  return [...guilds.values()].filter((g) => can('manage_webhooks', g))
    .sort((a, b) => String(a.name).localeCompare(String(b.name))).map((g) => ({ value: g.id, label: g.name }));
}

/** Text channels of one guild, in position order, as select options. */
export function followChannels(channels, guildId) {
  return [...channels.values()].filter((c) => c.guild_id === guildId && c.type === 'text')
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.name).localeCompare(String(b.name)))
    .map((c) => ({ value: c.id, label: '#' + c.name }));
}

export function install(app) {
  app.loadStyle('features/announcements.css');
  const { h } = app;
  // a hand-held megaphone: grip, a cone that flares to a wide bell, a handle under it. The voice speaker is a box with sound arcs.
  app.addIcon('megaphone', 'M3 10.5v3a1 1 0 0 0 1 1h2.5L18 19.5v-15L6.5 9.5H4a1 1 0 0 0-1 1zM18 4.5v15M7 14.6l1.6 4.9h3.2l-1.3-3.4M21 10v4');
  app.addChannelType({ type: 'announcement', label: 'Announcement', icon: 'megaphone' });

  const me = () => app.state.me?.id;
  const can = (perm, guild) => !!guild && !!app.can(perm, guild, me());
  const fail = (e) => { if (!e || !e.toasted) app.toast((e && e.message) || 'Something went wrong.'); };
  const guildOf = (channel) => (channel ? app.state.guilds.get(channel.guild_id) : undefined);

  // ---- composer lock ----
  let lockShown = null;
  function refreshLock() {
    const channel = app.state.channels.get(app.state.channelId);
    const reason = composerReason(channel, can('manage_messages', guildOf(channel)));
    if (reason === lockShown) return;
    lockShown = reason;
    app.setComposerLock('announcements', reason);
  }
  app.on('channel-selected', refreshLock);
  app.on('ready', refreshLock);
  app.on('dispatch', (t) => { if (/^(GUILD|CHANNEL)_/.test(t)) refreshLock(); });
  app.on('logout', () => { lockShown = null; app.setComposerLock('announcements', null); });

  // ---- Publish ----
  app.addMessageAction({
    id: 'announcement-publish', icon: 'megaphone', label: 'Publish',
    when: (m, ctx) => canPublish(m, ctx?.channel, me(), can('manage_messages', ctx?.guild ?? guildOf(ctx?.channel))),
    async run(m) {
      try {
        const updated = await app.request('POST', `/api/channels/${encodeURIComponent(m.channel_id)}/messages/${encodeURIComponent(m.id)}/crosspost`);
        if (updated) app.upsertMessage(updated);
        app.toast('Published to followers');
      } catch (e) { fail(e); }
    },
  });

  // ---- tags and the "From" line ----
  app.addMessageDecorator((m, { before, after }) => {
    const label = crosspostLabel(m.crosspost_from);
    if (label) before.append(h('div', { class: 'ann-from' }, h('span', { class: 'ann-from-icon', 'aria-hidden': 'true' }, app.icon('megaphone')), h('span', null, label)));
    if (m.published) after.append(h('span', { class: 'ann-tag' }, 'Published'));
  });

  // ---- Follow ----
  async function followFlow(channel) {
    const guilds = followGuilds(app.state.guilds, (perm, g) => can(perm, g));
    if (!guilds.length) { app.toast('You need the manage webhooks permission in a server to follow a channel.'); return; }
    let guildId = guilds[0].value;
    if (guilds.length > 1) {
      const pick = await app.dialog({
        title: 'Follow ' + (channel.name ? '#' + channel.name : 'channel'), text: 'Choose the space that will receive these announcements.',
        submitLabel: 'Next', fields: [{ name: 'guild', label: 'Server', type: 'select', value: guildId, options: guilds }],
      });
      if (!pick) return;
      guildId = pick.guild;
    }
    const options = followChannels(app.state.channels, guildId);
    if (!options.length) { app.toast('That space has no text channels.'); return; }
    const done = await app.dialog({
      title: 'Follow ' + (channel.name ? '#' + channel.name : 'channel'), text: 'Published announcements are copied into this channel.',
      submitLabel: 'Follow', fields: [{ name: 'target', label: 'Channel', type: 'select', value: options[0].value, options }],
      onSubmit: async ({ target }) => {
        await app.request('POST', `/api/channels/${encodeURIComponent(channel.id)}/followers`, { channel_id: target });
      },
    });
    if (done) app.toast('Following ' + (channel.name ? '#' + channel.name : 'the channel'));
  }

  app.addHeaderAction({
    id: 'announcement-follow', icon: 'link', label: 'Follow',
    when: (channel) => !!channel && channel.type === 'announcement' && followGuilds(app.state.guilds, (perm, g) => can(perm, g)).length > 0,
    run: (channel) => followFlow(channel).catch(fail),
  });
}
