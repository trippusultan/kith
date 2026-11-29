// Private notes (FEATURES.md 3.18.1): a "Note" box on other people's profile cards that only you can see.
export const MAX_NOTE = 256;

export function install(app) {
  app.loadStyle('features/notes.css');
  const { h } = app;
  let notes = new Map(); // user id -> note text, kept up to date while you type so a re-render keeps it
  const timers = new Map();

  app.on('ready', (d) => { notes = new Map(Object.entries(d?.notes || {})); });
  app.on('logout', () => { notes = new Map(); for (const t of timers.values()) clearTimeout(t); timers.clear(); });
  app.on('dispatch', (t, d) => {
    if (t !== 'NOTE_UPDATE' || !d || timers.has(d.user_id)) return; // a save of ours is pending: keep what is typed
    if (d.note) notes.set(d.user_id, d.note); else notes.delete(d.user_id);
  });

  const save = (userId, status) => {
    clearTimeout(timers.get(userId));
    timers.delete(userId);
    const note = notes.get(userId) ?? '';
    status.textContent = 'saving';
    app.request('PUT', `/api/users/@me/notes/${encodeURIComponent(userId)}`, { note })
      .then(() => { if (status.isConnected) status.textContent = 'saved'; })
      .catch((e) => { status.textContent = ''; if (!e || !e.toasted) app.toast((e && e.message) || 'Could not save the note.'); });
  };

  app.provide('profileNote', (user) => {
    const id = 'note-' + user.id;
    const status = h('span', { class: 'nt-status', 'aria-live': 'polite' });
    const box = h('textarea', {
      class: 'nt-box', id, rows: 2, maxlength: String(MAX_NOTE), placeholder: 'Only you can see this',
      oninput: (e) => {
        const v = e.target.value;
        if (v.trim()) notes.set(user.id, v); else notes.delete(user.id);
        status.textContent = '';
        clearTimeout(timers.get(user.id));
        timers.set(user.id, setTimeout(() => save(user.id, status), 700));
      },
      onblur: () => { if (timers.has(user.id)) save(user.id, status); },
      onkeydown: (e) => { if (e.key === 'Escape') e.stopPropagation(); }, // Escape blurs here instead of closing mid-edit
    });
    box.value = notes.get(user.id) ?? '';
    return h('div', { class: 'nt' }, h('label', { class: 'pf-label nt-label', for: id }, 'note', status), box);
  });
}
