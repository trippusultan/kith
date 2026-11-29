// Account settings (FEATURES.md 3.15.9): change username or password, and see or end signed-in sessions.
const USERNAME_RE = /^[A-Za-z0-9_.]{2,32}$/;

/**
 * Turns the dialog's values into a PATCH body, or an error to show in place.
 * values: { username, current_password, password, confirm }; me: { username }.
 */
export function checkForm(values, me) {
  const username = String(values.username ?? '').trim();
  const password = String(values.password ?? '');
  const confirm = String(values.confirm ?? '');
  const body = {};
  if (username && username !== me?.username) {
    if (!USERNAME_RE.test(username)) return { error: 'Usernames are 2 to 32 characters: letters, digits, "_" or ".".' };
    body.username = username;
  }
  if (password || confirm) {
    if (password.length < 8 || password.length > 128) return { error: 'The new password must be 8 to 128 characters.' };
    if (password !== confirm) return { error: 'The new password and its confirmation do not match.' };
    body.password = password;
  }
  if (!Object.keys(body).length) return { error: 'Nothing to change yet.' };
  if (!values.current_password) return { error: 'Enter your current password to save changes.' };
  body.current_password = String(values.current_password);
  return { body };
}

/** A short device name from a User-Agent string, e.g. "Firefox on Windows". */
export function describeAgent(ua) {
  if (typeof ua !== 'string' || !ua.trim()) return 'Unknown device';
  const browser = [[/Edg(e|A|iOS)?\//, 'Edge'], [/OPR\/|Opera/, 'Opera'], [/Firefox\/|FxiOS/, 'Firefox'], [/Chrome\/|CriOS/, 'Chrome'], [/Safari\//, 'Safari'], [/curl\//i, 'curl']]
    .find(([re]) => re.test(ua));
  const os = [[/Windows/, 'Windows'], [/Android/, 'Android'], [/iPhone|iPad|iOS/, 'iOS'], [/Mac OS X|Macintosh/, 'macOS'], [/CrOS/, 'ChromeOS'], [/Linux/, 'Linux']]
    .find(([re]) => re.test(ua));
  if (browser && os) return `${browser[1]} on ${os[1]}`;
  if (browser || os) return (browser || os)[1];
  return ua.trim().slice(0, 60);
}

/** "just now", "5 minutes ago", "3 days ago". */
export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 'unknown';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  const unit = (n, name) => `${n} ${name}${n === 1 ? '' : 's'} ago`;
  if (s < 3600) return unit(Math.floor(s / 60), 'minute');
  if (s < 86400) return unit(Math.floor(s / 3600), 'hour');
  return unit(Math.floor(s / 86400), 'day');
}

// Shown by the dialog as written (it maps errors without a status to the offline text).
const problem = (message) => Object.assign(new Error(message), { status: 400, error: 'client' });
const reason = (e) => (e?.status ? e.message : 'Cannot reach the server. Check your connection.');

export function install(app) {
  const { h } = app;
  app.loadStyle('features/account.css');

  let open = null; // { dlg, seq, closed }

  function sessionsSection(state) {
    const list = h('ul', { class: 'acct-list', 'aria-label': 'Signed-in sessions' });
    const status = h('p', { class: 'acct-note', role: 'status' });
    const others = h('button', { class: 'btn btn-quiet danger', type: 'button' }, app.icon('logout'), 'Log out everywhere else');
    others.hidden = true;
    list.append(h('li', { class: 'acct-wait' }, app.waiting('loading sessions'))); // until the first answer replaces it
    let busy = false;

    const guard = async (fn) => {
      if (busy) return;
      busy = true;
      let failure = '';
      try { await fn(); } catch (e) { failure = reason(e); } finally { busy = false; }
      if (state.closed) return;
      await load();
      if (failure) status.textContent = failure;
    };
    async function load() {
      const mine = ++state.seq;
      let rows;
      try { rows = await app.request('GET', '/api/users/@me/sessions'); } catch (e) {
        if (!state.closed && mine === state.seq) { list.querySelector('.acct-wait')?.remove(); status.textContent = 'Sessions could not be loaded.'; }
        return;
      }
      if (state.closed || mine !== state.seq) return;
      rows = Array.isArray(rows) ? rows : [];
      status.textContent = '';
      list.replaceChildren(...rows.map((s) => {
        const label = describeAgent(s.user_agent);
        const handheld = /Android|iOS/.test(label);
        return h('li', { class: 'acct-session' + (s.current ? ' current' : '') },
          h('span', { class: 'acct-device' }, app.icon(handheld ? 'phone' : 'monitor')),
          h('div', { class: 'acct-session-text' },
            h('span', { class: 'acct-session-name' }, label, s.current && h('span', { class: 'hl acct-here' }, 'this device')),
            h('span', { class: 'acct-meta' }, `active ${ago(s.last_seen)} · signed in ${ago(s.created_at)}`)),
          s.current ? null : h('button', {
            class: 'btn btn-quiet', type: 'button', 'aria-label': `Log out ${label}, active ${ago(s.last_seen)}`,
            onclick: () => guard(() => app.request('DELETE', `/api/users/@me/sessions/${encodeURIComponent(s.id)}`)),
          }, 'Log out'));
      }));
      others.hidden = rows.filter((s) => !s.current).length === 0;
    }
    others.addEventListener('click', () => guard(() => app.request('DELETE', '/api/users/@me/sessions')));
    load();
    return h('section', { class: 'acct-sessions', 'aria-labelledby': 'acct-sessions-title' },
      h('h3', { id: 'acct-sessions-title', class: 'dlg-section' }, 'Where you are signed in'), status, list, others);
  }

  async function openSettings() {
    if (open) { open.dlg?.querySelector('input')?.focus(); return null; }
    const me = app.state.me;
    if (!me) return null;
    const state = { dlg: null, seq: 0, closed: false };
    open = state;
    try {
      return await app.dialog({
        title: 'Account settings',
        fields: [
          { name: 'username', label: 'Username', value: me.username, maxlength: 32, autocomplete: 'username', section: 'Sign-in name', hint: '2 to 32 letters, numbers, _ or .' },
          { name: 'password', label: 'New password', type: 'password', maxlength: 128, autocomplete: 'new-password', section: 'Password', hint: 'Leave both empty to keep the password you have.' },
          { name: 'confirm', label: 'New password, again', type: 'password', maxlength: 128, autocomplete: 'new-password', section: 'Password' },
          { name: 'current_password', label: 'Current password', type: 'password', maxlength: 128, autocomplete: 'current-password', section: 'Confirm it’s you',
            hint: 'Needed to save either change. A new password signs out your other devices.' },
        ],
        submitLabel: 'Save changes',
        content: (box, dlg) => { state.dlg = dlg; dlg.classList.add('acct-dlg'); box.append(sessionsSection(state)); },
        async onSubmit(values) {
          const checked = checkForm(values, app.state.me);
          if (checked.error) throw problem(checked.error);
          let user;
          try { user = await app.request('PATCH', '/api/users/@me', checked.body); } catch (e) {
            if (e?.error === 'invalid_credentials') throw problem('Your current password is wrong.');
            if (e?.error === 'username_taken') throw problem('That username is already taken.');
            throw e;
          }
          if (user?.username && app.state.me) { app.state.me.username = user.username; app.rerender('all'); }
          app.toast(checked.body.password ? 'Account updated. Other devices were logged out.' : 'Account updated.');
        },
      });
    } finally {
      state.closed = true;
      if (open === state) open = null;
    }
  }

  app.addUserMenuItem({ id: 'account-settings', label: 'Account settings', run: () => { openSettings().catch((e) => { console.error('[parley]', e); app.toast(reason(e)); }); } });

  app.on('dispatch', (t, d) => {
    if (t !== 'USER_UPDATE' || !d?.user || d.user.id !== app.state.me?.id) return;
    if (app.state.me.username !== d.user.username) { app.state.me.username = d.user.username; app.rerender('all'); }
  });
  app.on('logout', () => { if (open) { open.closed = true; open.dlg?.close(); open = null; } });
}
