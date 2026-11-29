// Two-factor authentication (FEATURES.md 3.16.10): the "Security" dialog in the user menu.
import { qr, qrPath } from '../qr.js';
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Base32 text (RFC 4648, padding and spaces ignored) to bytes. */
function b32decode(text) {
  let bits = 0; let value = 0; const out = [];
  for (const ch of String(text).toUpperCase().replace(/[\s=-]+/g, '')) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error('Not a base32 secret.');
    value = ((value << 5) | v) & 0xffff; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Uint8Array.from(out);
}

// Synchronous SHA-1 so totp() stays a pure function (crypto.subtle is async).
function sha1(bytes) {
  const rol = (x, n) => (x << n) | (x >>> (32 - n));
  const len = bytes.length;
  const padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor((len * 8) / 0x100000000));
  view.setUint32(padded.length - 4, (len * 8) >>> 0);
  let h0 = 0x67452301; let h1 = 0xefcdab89; let h2 = 0x98badcfe; let h3 = 0x10325476; let h4 = 0xc3d2e1f0;
  const w = new Array(80);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 80; i++) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let a = h0; let b = h1; let c = h2; let d = h3; let e = h4;
    for (let i = 0; i < 80; i++) {
      let f; let k;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const t = (rol(a, 5) + f + e + k + w[i]) | 0;
      e = d; d = c; c = rol(b, 30); b = a; a = t;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
  }
  const out = new Uint8Array(20);
  const ov = new DataView(out.buffer);
  [h0, h1, h2, h3, h4].forEach((x, i) => ov.setUint32(i * 4, x >>> 0));
  return out;
}

function hmacSha1(key, msg) {
  if (key.length > 64) key = sha1(key);
  const ipad = new Uint8Array(64 + msg.length); const opad = new Uint8Array(84);
  for (let i = 0; i < 64; i++) { const kb = key[i] ?? 0; ipad[i] = kb ^ 0x36; opad[i] = kb ^ 0x5c; }
  ipad.set(msg, 64);
  opad.set(sha1(ipad), 64);
  return sha1(opad);
}

/** The six digit TOTP code (RFC 6238, HMAC-SHA1, 30 s steps) for a base32 secret at a time in milliseconds. */
export function totp(secretBase32, timeMs) {
  const step = Math.floor(timeMs / 30000);
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setUint32(0, Math.floor(step / 0x100000000));
  new DataView(msg.buffer).setUint32(4, step >>> 0);
  const h = hmacSha1(b32decode(secretBase32), msg);
  const o = h[19] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1000000).padStart(6, '0');
}

/** "ABCD EFGH ..." so a secret is easy to read and type. */
/** The otpauth link as a QR code: an SVG on its own light paper, since scanners want dark on light in every theme. */
export function qrCode(text) {
  let code;
  try { code = qr(text); } catch { return null; } // too long to encode: the key and link below still work
  const ns = 'http://www.w3.org/2000/svg', n = code.size + 8;
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${n} ${n}`);
  svg.setAttribute('class', 'mfa-qr');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'QR code for your authenticator app');
  svg.setAttribute('shape-rendering', 'crispEdges');
  const paper = document.createElementNS(ns, 'rect');
  paper.setAttribute('width', n); paper.setAttribute('height', n);
  const ink = document.createElementNS(ns, 'path');
  ink.setAttribute('d', qrPath(code));
  svg.append(paper, ink);
  return svg;
}

export const groupSecret = (secret) => String(secret).replace(/\s+/g, '').replace(/(.{4})(?=.)/g, '$1 ');

/** The text file offered by "Download as text". */
export const backupCodesText = (codes) => `Kith backup codes\nEach code works once.\n\n${codes.join('\n')}\n`;

export function install(app) {
  const { h } = app;
  app.loadStyle('features/mfa.css');
  let current = null; // the dialog on screen
  let epoch = 0; // bumped on logout so a flow in progress stops

  const copy = async (text, what) => {
    try { await navigator.clipboard.writeText(text); app.toast(`${what} copied.`); } catch { app.toast('Could not copy. Select the text and copy it by hand.'); }
  };
  const download = (codes) => {
    const url = URL.createObjectURL(new Blob([backupCodesText(codes)], { type: 'text/plain' }));
    const a = h('a', { href: url, download: 'kith-backup-codes.txt' });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const show = (opts) => {
    const mine = epoch;
    return app.dialog({
      ...opts,
      content: (box, dlg) => { current = dlg; dlg.classList.add('mfa-dlg'); opts.content?.(box, dlg); },
    }).finally(() => { current = null; }).then((r) => (mine === epoch ? r : null));
  };
  const codeOf = (dlg) => dlg.querySelector('input[name=code]')?.value.trim() ?? '';

  async function showBackup(codes) {
    await show({
      title: 'Your backup codes',
      text: 'Keep these somewhere safe. Each code works once if you lose your authenticator. They will not be shown again.',
      submitLabel: false, cancelLabel: 'Done',
      content: (box) => {
        box.append(
          h('ol', { class: 'mfa-codes', 'aria-label': 'Backup codes' }, codes.map((c, i) => h('li', null, h('span', { class: 'mfa-n', 'aria-hidden': 'true' }, String(i + 1).padStart(2, '0')), h('span', { class: 'mfa-code' }, c)))),
          h('div', { class: 'mfa-row' },
            h('button', { class: 'btn', type: 'button', onclick: () => copy(codes.join('\n'), 'Backup codes') }, app.icon('copy'), 'Copy all'),
            h('button', { class: 'btn', type: 'button', onclick: () => download(codes) }, app.icon('down'), 'Download as text')));
      },
    });
  }

  async function turnOn() {
    let setup = null;
    const asked = await show({
      title: 'Turn on two-factor authentication',
      text: 'After your password, Kith will also ask for a code from an authenticator app on your phone. Enter your password to start.',
      fields: [{ name: 'password', label: 'Password', type: 'password', maxlength: 128, autocomplete: 'current-password' }],
      submitLabel: 'Continue',
      onSubmit: async (v) => { setup = await app.request('POST', '/api/users/@me/mfa/totp', { password: v.password }); },
    });
    if (!asked || !setup) return;
    let codes = null;
    const verified = await show({
      title: 'Add Kith to your authenticator',
      // the key comes first and the code field last, in the order the steps happen
      lead: () => h('ol', { class: 'mfa-steps' },
        h('li', null,
          h('p', { class: 'mfa-step' }, 'Scan the code with your authenticator app. No camera? Add the key by hand, or open the link on the phone that has the app.'),
          h('div', { class: 'mfa-scan' },
            qrCode(setup.otpauth_url),
            h('div', { class: 'mfa-manual' },
              h('span', { class: 'mfa-label' }, 'key'),
              h('div', { class: 'mfa-secret' },
                h('code', { class: 'mfa-secret-text', 'aria-label': 'Secret key' }, groupSecret(setup.secret)),
                h('button', { class: 'icon-btn mfa-copy', type: 'button', title: 'Copy key', 'aria-label': 'Copy key', onclick: () => copy(setup.secret, 'Key') }, app.icon('copy'))),
              h('div', { class: 'mfa-row' },
                h('a', { class: 'btn', href: setup.otpauth_url }, app.icon('link'), 'Open in app'),
                h('button', { class: 'btn btn-quiet', type: 'button', onclick: () => copy(setup.otpauth_url, 'Link') }, 'Copy link'))))),
        h('li', null, h('p', { class: 'mfa-step' }, 'Type the six-digit code the app shows. It changes every 30 seconds.'))),
      fields: [{ name: 'code', label: 'Code', maxlength: 8, placeholder: '000000', variant: 'code' }],
      submitLabel: 'Verify and turn on',
      onSubmit: async (v) => { codes = (await app.request('POST', '/api/users/@me/mfa/totp/enable', { code: v.code })).backup_codes; },
    });
    if (verified && codes) await showBackup(codes);
  }

  async function manage(status) {
    let next = null; // 'codes' | 'off'
    let codes = null;
    const act = (kind, fn) => async (dlg) => {
      const code = codeOf(dlg);
      const err = dlg.querySelector('.form-error');
      try { await fn(code); next = kind; dlg.close(); } catch (e) { if (err) err.textContent = e?.message || 'Something went wrong.'; }
    };
    await show({
      title: 'Security',
      lead: () => h('div', { class: 'mfa-state' },
        h('span', { class: 'mfa-on' }, app.icon('check')),
        h('div', null, h('p', { class: 'mfa-state-title' }, 'Two-factor authentication is on'),
          h('p', { class: 'mfa-left' }, `${status.backup_codes_left} unused backup ${status.backup_codes_left === 1 ? 'code' : 'codes'}`))),
      text: 'To change anything, enter a code from your authenticator app or one of your backup codes.',
      fields: [{ name: 'code', label: 'Code', maxlength: 20, variant: 'code', inputmode: 'text' }],
      submitLabel: 'Make new backup codes',
      onSubmit: async (v) => { codes = (await app.request('POST', '/api/users/@me/mfa/backup-codes', { code: v.code })).backup_codes; next = 'codes'; },
      content: (box, dlg) => {
        box.append(h('button', {
          class: 'btn btn-quiet danger', type: 'button',
          onclick: () => act('off', (code) => app.request('DELETE', '/api/users/@me/mfa/totp', { code }))(dlg),
        }, 'Turn off two-factor authentication'));
      },
    });
    if (next === 'codes' && codes) await showBackup(codes);
    else if (next === 'off') app.toast('Two-factor authentication is off.');
  }

  async function open() {
    if (current) { current.querySelector('input')?.focus(); return; }
    const status = await app.request('GET', '/api/users/@me/mfa');
    if (status.enabled) await manage(status); else await turnOn();
  }

  app.addUserMenuItem({
    id: 'security', label: 'Security',
    run: () => { open().catch((e) => { console.error('[parley]', e); app.toast(e?.status ? e.message : 'Cannot reach the server. Check your connection.'); }); },
  });
  app.on('logout', () => { epoch++; current?.close(); current = null; });
}
