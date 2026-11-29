// Soundboard on the client (FEATURES.md 3.16.7): a voice-bar popover to play guild sounds, local playback of
// SOUNDBOARD_PLAY, and the guild menu "Soundboard" dialog (upload, edit, delete).
import { apiUrl } from '../server.js';

export const VOLUME_KEY = 'parley.soundboard.volume';
const NOTE = '♪';

/** The sound's media url when it is a same-origin sound path, else null. */
export const safeSoundUrl = (url) => (typeof url === 'string' && /^\/api\/sound-media\/[0-9a-f]{32}$/.test(url) ? url : null);
/** True when the voice state (from the voice feature's `voiceState()`) is in `channelId` and not deafened. */
export const hearsChannel = (vs, channelId) => !!vs && vs.channel_id != null && String(vs.channel_id) === String(channelId) && !vs.deafened;
/** Playback gain 0-1: the sound's own volume times the local slider (0-1). */
export const gain = (sound, local) => {
  const a = Number(sound?.volume); const b = Number(local);
  return Math.min(1, Math.max(0, (Number.isFinite(a) ? a : 1) * (Number.isFinite(b) ? b : 1)));
};
/** Local volume from a stored string, default 1. */
export const parseLocal = (raw) => { const n = raw == null || raw === '' ? NaN : Number(raw); return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 1; };

export function install(app) {
  app.loadStyle('features/soundboard.css');
  const { h } = app;
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
  };
  let local = parseLocal(store.get(VOLUME_KEY));
  const playing = new Set();
  let pop = null; // { el, button, off }

  const voiceState = () => { try { return app.use('voiceState')?.() ?? null; } catch { return null; } };
  const soundsOf = (guildId) => app.state.guilds.get(guildId)?.sounds ?? [];

  function playLocal(sound) {
    const url = safeSoundUrl(sound?.url);
    if (!url) return;
    try {
      const a = new Audio(apiUrl(url));
      a.volume = gain(sound, local);
      playing.add(a);
      const done = () => playing.delete(a);
      a.addEventListener('ended', done); a.addEventListener('error', done);
      const p = a.play();
      if (p && p.catch) p.catch(done);
    } catch { /* audio unavailable */ }
  }
  const stopAll = () => { for (const a of playing) { try { a.pause(); } catch { /* ignore */ } } playing.clear(); };

  function closePop(refocus = true) {
    if (!pop) return;
    const { el, button, off } = pop;
    pop = null;
    off();
    try { el.hidePopover?.(); } catch { /* not shown */ }
    el.remove();
    if (refocus && button?.isConnected) button.focus();
  }

  function openPop(button) {
    if (pop) { closePop(); return; }
    const vs = voiceState();
    const channelId = vs?.channel_id;
    const sounds = soundsOf(vs?.guild_id);
    const canPlay = channelId != null && !vs.deafened && !vs.suppress;
    const slider = h('input', {
      type: 'range', min: '0', max: '1', step: '0.05', value: String(local), 'aria-label': 'Soundboard volume',
      oninput: () => { local = parseLocal(slider.value); store.set(VOLUME_KEY, String(local)); },
    });
    const grid = h('div', { class: 'sb-grid', role: 'group', 'aria-label': 'Sounds' });
    const error = h('p', { class: 'form-error', role: 'alert' });
    for (const s of sounds) {
      grid.append(h('div', { class: 'sb-item' },
        h('button', {
          class: 'sb-play', type: 'button', title: canPlay ? 'Play in the channel' : 'Join a voice channel, undeafened, to play for everyone',
          disabled: canPlay ? null : true,
          onclick: async () => {
            error.textContent = '';
            try { await app.request('POST', `/api/channels/${encodeURIComponent(channelId)}/soundboard`, { sound_id: s.id }); } catch (e) { error.textContent = e?.message || 'Could not play that sound.'; }
          },
        }, h('span', { class: 'sb-emoji', 'aria-hidden': 'true' }, s.emoji || NOTE), h('span', { class: 'sb-name' }, s.name)),
        h('button', { class: 'icon-btn sb-preview', type: 'button', title: 'Preview ' + s.name, 'aria-label': 'Preview ' + s.name, onclick: () => playLocal(s) }, app.icon('speaker'))));
    }
    if (!sounds.length) grid.append(h('p', { class: 'sb-empty' }, 'No sounds yet. Add some from the space menu.'));
    const el = h('div', { class: 'sb-pop', popover: 'manual', role: 'dialog', 'aria-label': 'Soundboard' },
      h('div', { class: 'sb-vol' }, h('label', null, 'Volume ', slider)), grid, error);
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closePop(); } };
    const onDown = (e) => { if (!el.contains(e.target) && !button.contains(e.target)) closePop(false); };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    pop = { el, button, off: () => { document.removeEventListener('keydown', onKey, true); document.removeEventListener('pointerdown', onDown, true); } };
    document.body.append(el);
    try { el.showPopover?.(); } catch { /* fall back to a plain box */ }
    const r = button.getBoundingClientRect();
    el.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 320)) + 'px';
    el.style.bottom = Math.max(8, window.innerHeight - r.top + 8) + 'px';
    (el.querySelector('.sb-play:not([disabled])') ?? slider).focus();
  }

  app.provide('voiceBarActions', () => [{ id: 'soundboard', icon: 'speaker', label: 'Soundboard', run: (button) => openPop(button) }]);

  app.on('dispatch', (t, d) => {
    if (!d) return;
    if (t === 'GUILD_SOUNDBOARD_UPDATE' && app.state.guilds.has(d.guild_id)) {
      app.upsertGuild({ id: d.guild_id, sounds: Array.isArray(d.sounds) ? d.sounds : [] });
    } else if (t === 'SOUNDBOARD_PLAY') {
      if (!hearsChannel(voiceState(), d.channel_id)) return;
      const sound = soundsOf(d.guild_id).find((s) => s.id === d.sound_id);
      if (sound) playLocal(sound);
    }
  });
  app.on('logout', () => { closePop(false); stopAll(); local = parseLocal(store.get(VOLUME_KEY)); });

  app.addGuildMenuItem({ id: 'soundboard', label: 'Soundboard', when: (g) => !!g && app.can('manage_emojis', g), run: (g) => openDialog(g.id) });

  async function openDialog(guildId) {
    const error = h('p', { class: 'form-error', role: 'alert' });
    const list = h('ul', { class: 'sb-list' });
    const nameInput = h('input', { type: 'text', maxlength: '32', placeholder: 'airhorn', autocomplete: 'off', 'aria-label': 'Sound name' });
    const emojiInput = h('input', { type: 'text', maxlength: '8', placeholder: 'Emoji (optional)', autocomplete: 'off', 'aria-label': 'Sound emoji (optional)' });
    const fileInput = h('input', { type: 'file', accept: 'audio/mpeg,audio/ogg,audio/wav', 'aria-label': 'Sound file' });
    const addBtn = h('button', { class: 'btn btn-primary', type: 'button' }, 'Add sound');
    let off = () => {};
    const base = `/api/guilds/${encodeURIComponent(guildId)}/sounds`;

    const draw = () => {
      const sounds = soundsOf(guildId);
      list.replaceChildren(...(sounds.length ? sounds.map((s) => {
        const name = h('input', { type: 'text', maxlength: '32', value: s.name, 'aria-label': 'Name of ' + s.name });
        const vol = h('input', { type: 'range', min: '0', max: '1', step: '0.05', value: String(s.volume), 'aria-label': 'Volume of ' + s.name });
        return h('li', { class: 'sb-row' }, h('span', { class: 'sb-emoji', 'aria-hidden': 'true' }, s.emoji || NOTE), name, vol,
          h('button', { class: 'icon-btn', type: 'button', title: 'Preview', 'aria-label': 'Preview ' + s.name, onclick: () => playLocal(s) }, app.icon('speaker')),
          h('button', { class: 'btn', type: 'button', onclick: () => call(() => app.request('PATCH', `${base}/${encodeURIComponent(s.id)}`, { name: name.value, volume: Number(vol.value) })) }, 'Save'),
          h('button', { class: 'icon-btn danger', type: 'button', title: 'Delete ' + s.name, 'aria-label': 'Delete ' + s.name, onclick: () => call(() => app.request('DELETE', `${base}/${encodeURIComponent(s.id)}`)) }, app.icon('trash')));
      }) : [h('li', { class: 'sb-empty' }, 'No sounds yet.')]));
    };
    const refresh = async () => {
      const sounds = await app.request('GET', base);
      if (Array.isArray(sounds)) app.upsertGuild({ id: guildId, sounds });
      draw();
    };
    async function call(fn) {
      error.textContent = '';
      addBtn.disabled = true;
      try { await fn(); await refresh(); return true; } catch (e) { error.textContent = e?.message || 'Something went wrong.'; return false; } finally { addBtn.disabled = false; }
    }
    addBtn.addEventListener('click', async () => {
      const name = nameInput.value.trim(); const file = fileInput.files[0];
      if (name.length < 2 || name.length > 32) { error.textContent = 'Names are 2 to 32 characters.'; nameInput.focus(); return; }
      if (!file) { error.textContent = 'Choose an mp3, ogg or wav file.'; fileInput.focus(); return; }
      if (file.size > 512 * 1024) { error.textContent = 'Sounds can be at most 512 KiB.'; return; }
      await call(async () => {
        const fd = new FormData();
        fd.append('name', name);
        if (emojiInput.value.trim()) fd.append('emoji', emojiInput.value.trim());
        fd.append('file', file, file.name);
        const res = await app.authFetch(base, { method: 'POST', body: fd });
        if (!res.ok) {
          let data = null;
          try { data = await res.json(); } catch { data = null; }
          throw new Error((data && data.message) || 'Could not add the sound.');
        }
        nameInput.value = ''; emojiInput.value = ''; fileInput.value = '';
      });
    });
    for (const i of [nameInput, emojiInput]) i.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addBtn.click(); } });

    await app.dialog({
      title: 'Soundboard', text: 'Members in a voice channel can play these for everyone listening. Up to 24 sounds.', submitLabel: false, cancelLabel: 'Close',
      content(extra, dlg) {
        extra.append(h('div', { class: 'sb-add' }, nameInput, emojiInput, fileInput, addBtn), error, list);
        off = app.on('dispatch', (t, d) => { if (t === 'GUILD_SOUNDBOARD_UPDATE' && d?.guild_id === guildId) draw(); });
        dlg.addEventListener('close', () => off());
        draw();
        refresh().catch(() => {});
      },
    });
    off();
  }
}
