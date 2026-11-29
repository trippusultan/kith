// Touch gestures with a haptic tick: on a phone, slide the conversation right to pull the channel drawer out, slide
// the open drawer left to put it away, and slide a message left to reply to it. Each gesture ticks once when it
// crosses the point where letting go would act, and again if it is pulled back. Touch only; mouse and pen are unchanged.

const coarse = matchMedia('(pointer: coarse)');
let iosSwitch = null;

/** One short haptic tick. Android: the Vibration API. iOS Safari (18+) has none, but toggling a switch checkbox ticks. */
export function tick() {
  if (!coarse.matches) return;
  if (typeof navigator.vibrate === 'function') { try { navigator.vibrate(8); } catch { /* not allowed yet */ } return; }
  if (!iosSwitch) {
    iosSwitch = document.createElement('label');
    iosSwitch.setAttribute('aria-hidden', 'true');
    iosSwitch.style.cssText = 'position:fixed;left:-99px;top:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none';
    const input = document.createElement('input');
    input.type = 'checkbox'; input.setAttribute('switch', ''); input.tabIndex = -1;
    iosSwitch.append(input);
    iosSwitch.addEventListener('click', (e) => e.stopPropagation()); // the tick's click is not a tap on the page
    document.body.append(iosSwitch);
  }
  iosSwitch.click();
}

const SKIP = 'input, textarea, select, [contenteditable="true"], pre, .crop-stage, .st-tabs, dialog, .menu, .panel, .msg.editing, .msg.touch-open, .msg-actions';
const LOCK = 10;       // px of travel before the gesture picks an axis
const REPLY_AT = 56;   // px a message slides before letting go replies
const FLICK = 0.45;    // px per ms: a quick flick acts even short of the halfway point

/**
 * nav: { app, main, rail, side, narrow (MediaQueryList), isOpen(), setOpen(open) }
 */
export function installSwipes(nav) {
  let g = null; // the gesture in progress

  const drawerWidth = () => nav.rail.offsetWidth + nav.side.offsetWidth;

  const start = (e) => {
    if (e.pointerType !== 'touch' || !e.isPrimary || g) return;
    const t = e.target instanceof Element ? e.target : null;
    if (!t || t.closest(SKIP)) return;
    // the screen's own edges belong to the browser's back and forward swipes
    if (e.clientX < 16 || e.clientX > innerWidth - 16) return;
    const narrow = nav.narrow.matches;
    const open = narrow && nav.isOpen();
    const msg = !open ? t.closest('.msg') : null;
    const canReply = !!msg?.querySelector('.msg-actions [data-action="reply"]');
    const inMain = nav.main.contains(t);
    if (!open && !(narrow && inMain) && !canReply) return;
    g = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, open, msg: canReply ? msg : null, narrow: narrow && (open || inMain), kind: null, armed: false, d: 0, v: 0, lastX: e.clientX, lastT: e.timeStamp };
  };

  const arm = (on) => { if (on !== g.armed) { g.armed = on; tick(); } };

  const move = (e) => {
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x; const dy = e.clientY - g.y;
    if (!g.kind) {
      if (Math.abs(dx) < LOCK && Math.abs(dy) < LOCK) return;
      if (Math.abs(dx) < Math.abs(dy) * 1.4) { g = null; return; } // a scroll: not ours
      if (g.open && dx < 0) g.kind = 'close';
      else if (!g.open && dx > 0 && g.narrow) g.kind = 'open';
      else if (!g.open && dx < 0 && g.msg) g.kind = 'reply';
      else { g = null; return; }
      g.w = drawerWidth();
      if (g.kind === 'reply') g.msg.classList.add('swiping');
      else nav.app.classList.add('nav-drag');
    }
    const dt = e.timeStamp - g.lastT;
    if (dt > 0) { g.v = (e.clientX - g.lastX) / dt; g.lastX = e.clientX; g.lastT = e.timeStamp; }
    if (g.kind === 'reply') {
      g.d = Math.max(-REPLY_AT * 1.4, Math.min(0, dx));
      g.msg.style.setProperty('--sx', g.d + 'px');
      g.msg.style.setProperty('--sp', Math.min(1, -g.d / REPLY_AT).toFixed(3));
      arm(-g.d >= REPLY_AT);
      return;
    }
    g.d = g.kind === 'open' ? Math.max(0, Math.min(g.w, dx)) : Math.max(0, Math.min(g.w, g.w + dx));
    nav.app.style.setProperty('--nav-x', (g.d - g.w) + 'px');
    nav.app.style.setProperty('--nav-p', (g.d / g.w).toFixed(3));
    arm(g.kind === 'open' ? g.d > g.w * 0.4 : g.d < g.w * 0.6);
  };

  const end = (e, cancelled) => {
    if (!g || e.pointerId !== g.id) return;
    const done = g; g = null;
    if (!done.kind) return;
    if (done.kind === 'reply') {
      const row = done.msg;
      row.classList.remove('swiping');
      row.style.removeProperty('--sx'); row.style.removeProperty('--sp');
      if (!cancelled && done.armed) row.querySelector('.msg-actions [data-action="reply"]')?.click();
    } else {
      nav.app.classList.remove('nav-drag');
      nav.app.style.removeProperty('--nav-x'); nav.app.style.removeProperty('--nav-p');
      const flick = done.kind === 'open' ? done.v > FLICK : done.v < -FLICK;
      if (!cancelled && (done.armed || flick)) { if (!done.armed) tick(); nav.setOpen(done.kind === 'open'); }
    }
    // the finger lifting after a slide is not a tap: keep it from opening a message's actions or following a link
    // (added after acting, so the reply button's own click above goes through; the haptic switch's click is let by,
    // or a quick next slide would lose its tick on iOS)
    const eat = (ev) => {
      if (iosSwitch?.contains(ev.target)) return;
      document.removeEventListener('click', eat, true);
      ev.preventDefault(); ev.stopPropagation();
    };
    document.addEventListener('click', eat, true);
    setTimeout(() => document.removeEventListener('click', eat, true), 400);
  };

  document.addEventListener('pointerdown', start, { passive: true });
  document.addEventListener('pointermove', move, { passive: true });
  document.addEventListener('pointerup', (e) => end(e, false), { passive: true });
  document.addEventListener('pointercancel', (e) => end(e, true), { passive: true });
}
