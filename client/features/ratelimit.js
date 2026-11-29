// Shows a small countdown above the composer after a rate-limited send; the draft stays in the input.
export function countdownText(seconds) {
  const s = Math.max(0, Math.ceil(Number(seconds) || 0));
  return s > 0 ? `Slow down. You can send again in ${s} second${s === 1 ? '' : 's'}.` : '';
}

/** A countdown belongs to the channel whose send was limited; selecting that same channel again keeps it. */
export const keepsCountdown = (selected, owner) => owner === null || selected === owner;

export function install(app) {
  app.loadStyle('features/ratelimit.css');
  const note = app.h('div', { class: 'rl-note', role: 'status', 'aria-live': 'polite', hidden: true });
  app.composer.tray.append(note);
  let timer = null;
  let until = 0;
  let owner = null;

  const stop = () => { clearInterval(timer); timer = null; note.hidden = true; note.textContent = ''; owner = null; };
  const tick = () => {
    const left = (until - Date.now()) / 1000;
    if (left <= 0) { stop(); return; }
    note.textContent = countdownText(left);
  };
  const start = (seconds, channel) => {
    owner = channel ?? null;
    clearInterval(timer);
    until = Date.now() + (Number(seconds) > 0 ? Number(seconds) : 1) * 1000;
    note.hidden = false;
    tick();
    timer = setInterval(tick, 500);
  };

  app.on('send-failed', (err, draft) => { if (err && err.status === 429) start(err.retry_after, draft?.channelId ?? app.state.channelId); });
  app.on('logout', stop);
  app.on('channel-selected', (id) => { if (!keepsCountdown(id ?? app.state.channelId, owner)) stop(); });
}
