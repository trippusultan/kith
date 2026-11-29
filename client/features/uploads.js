// Attachments on the client (FEATURES.md 3.3): paperclip, drag and drop, paste, a pending tray, an upload send transform,
// inline images and file cards. Pure helpers are exported so they can be tested without a DOM.

export const MAX_FILES = 4;
export const MAX_BYTES = 67 * 1048576; // the server's MAX_FILE
export const CHUNK_BYTES = 16 * 1048576; // the server's CHUNK: no request may carry more (instabox's proxy stops at 32 MiB)

/** Requests for a send: small files share a multipart request up to one chunk in all; a bigger file goes up in pieces. */
export function planUploads(list, chunk = CHUNK_BYTES) {
  const steps = []; let batch = null;
  for (const it of list) {
    if (it.file.size > chunk) { steps.push({ big: it }); continue; }
    if (!batch || batch.size + it.file.size > chunk) { batch = { items: [], size: 0 }; steps.push(batch); }
    batch.items.push(it); batch.size += it.file.size;
  }
  return steps;
}

export function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  return (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB';
}

/** Splits `incoming` into files that fit (count and size) and human-readable reasons for the rest. */
export function admit(current, incoming, { maxFiles = MAX_FILES, maxBytes = MAX_BYTES } = {}) {
  const accepted = []; const problems = [];
  for (const f of incoming) {
    if (current + accepted.length >= maxFiles) { problems.push(`You can attach up to ${maxFiles} files to a message.`); break; }
    if (f.size > maxBytes) { problems.push(`${f.name || 'A file'} is larger than ${formatSize(maxBytes)}.`); continue; }
    accepted.push(f);
  }
  return { accepted, problems: [...new Set(problems)] };
}

/** Only server-issued attachment urls are ever put into href/src. */
export const safeUrl = (url) => (typeof url === 'string' && url.startsWith('/api/attachments/') ? url : null);
export const isImage = (att) => typeof att?.content_type === 'string' && att.content_type.startsWith('image/');

/** The Error an upload request throws. A 429 was already toasted (with the real wait) by authFetch, so it is marked and carries retry_after. */
export function uploadError(status, data, retryHeader) {
  const code = (data && typeof data.error === 'string' && data.error) || 'http_' + status;
  const err = new Error((data && data.message) || code);
  err.status = status; err.error = code;
  if (data && Number.isSafeInteger(data.received)) err.received = data.received; // a chunked upload's position
  if (status === 429) {
    const wait = data && typeof data.retry_after === 'number' ? data.retry_after : Number(retryHeader);
    if (wait > 0) err.retry_after = wait;
    err.toasted = true;
  }
  return err;
}

/** Pending files belong to one channel; only selecting a different channel drops them (owner null = nothing pending). */
export const dropsPending = (selected, owner) => owner !== null && selected !== owner;

/** The attachment ids of exactly the snapshotted items, in order. */
export const idsOf = (list) => list.map((it) => it.att.id);

export function install(app) {
  app.loadStyle('features/uploads.css');
  const { h } = app;
  app.addIcon('paperclip', 'M20 11.5l-8.1 8.1a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8');
  app.addIcon('file', 'M6 3h8l4 4v14H6zM14 3v4h4');

  let items = []; // { file, url, att } for the channel in `channelId`
  let channelId = null;
  let uploading = false;
  let sending = null; // the snapshot of the send in progress
  const tray = h('div', { class: 'up-tray' });
  const picker = h('input', {
    type: 'file', multiple: true, hidden: true, tabindex: '-1', 'aria-hidden': 'true',
    onchange: () => { add([...picker.files]); picker.value = ''; },
  });
  (app.composer.form || app.composer.tray).append(picker);

  const release = () => { for (const it of items) if (it.url) URL.revokeObjectURL(it.url); items = []; };
  function reset() { release(); channelId = null; uploading = false; render(); }

  function render() {
    if (!items.length) { tray.remove(); tray.replaceChildren(); return; } // out of the tray when idle so the tray stays :empty
    tray.replaceChildren(...items.map((it, i) => h('div', { class: 'up-chip' + (uploading ? ' busy' : '') },
      it.url ? h('img', { class: 'up-thumb', src: it.url, alt: '' }) : h('span', { class: 'up-thumb up-ico', 'aria-hidden': 'true' }, app.icon('file')),
      h('span', { class: 'up-meta' }, h('span', { class: 'up-name' }, it.file.name), h('span', { class: 'up-size' }, uploading ? (it.progress ? `Uploading ${Math.round(it.progress * 100)}%` : 'Uploading') : formatSize(it.file.size))),
      h('button', {
        class: 'icon-btn', type: 'button', title: 'Remove ' + it.file.name, 'aria-label': 'Remove ' + it.file.name, disabled: uploading,
        onclick: () => { if (it.url) URL.revokeObjectURL(it.url); items.splice(items.indexOf(it), 1); render(); app.composer.focus(); },
      }, app.icon('close')))));
    if (!tray.isConnected) app.composer.tray.append(tray);
  }

  function add(files) {
    const ch = app.state.channelId;
    if (!ch || uploading || !files.length) return;
    if (channelId !== ch) { release(); channelId = ch; }
    // a 'limit' service (hearth) may raise the size cap for this user
    const raised = Number(app.use('limit')?.('uploadBytes', MAX_BYTES));
    const { accepted, problems } = admit(items.length, files, { maxBytes: raised > MAX_BYTES ? raised : MAX_BYTES });
    for (const f of accepted) items.push({ file: f, url: f.type.startsWith('image/') ? URL.createObjectURL(f) : null, att: null });
    if (problems.length) app.toast(problems[0]);
    render();
    if (accepted.length) app.composer.focus();
  }

  app.addComposerAction({ id: 'attach', icon: 'paperclip', label: 'Attach files', run: () => picker.click() });

  /* drag and drop and paste */
  const form = app.composer.form || app.composer.input;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  let depth = 0;
  form.addEventListener('dragenter', (e) => { if (hasFiles(e)) { depth++; form.classList.add('up-drop'); } });
  form.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  form.addEventListener('dragleave', (e) => { if (hasFiles(e) && --depth <= 0) { depth = 0; form.classList.remove('up-drop'); } });
  form.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; form.classList.remove('up-drop');
    add([...e.dataTransfer.files]);
  });
  app.composer.input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    add(files);
  });

  /* upload in a send transform */
  async function call(path, init) {
    const res = await app.authFetch(path, init);
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok) throw uploadError(res.status, data, res.headers.get('retry-after'));
    return data;
  }
  async function sendBatch(ch, list) {
    const fd = new FormData();
    for (const it of list) fd.append('file', it.file, it.file.name || 'file');
    const atts = await call(`/api/channels/${encodeURIComponent(ch)}/attachments`, { method: 'POST', body: fd });
    list.forEach((it, i) => { it.att = atts[i]; });
  }
  async function sendBig(ch, it) {
    const json = { 'content-type': 'application/json' };
    const { upload_id: id, chunk_bytes: step } = await call(`/api/channels/${encodeURIComponent(ch)}/attachments/chunked`,
      { method: 'POST', headers: json, body: JSON.stringify({ filename: it.file.name || 'file', size: it.file.size }) });
    let last = null;
    for (let off = 0; off < it.file.size;) {
      const piece = it.file.slice(off, off + step);
      const put = () => call(`/api/attachments/chunked/${id}?offset=${off}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: piece });
      // a dropped connection loses only this piece (the server discards a partial one): send it once more; if the server
      // says it already has it (its reply was what got lost), carry on from where it is
      const ahead = (err) => { if (err.status === 409 && err.received > off) return err.received; throw err; };
      let next = off + piece.size;
      try { last = await put(); } catch (err) {
        if (err.status) next = ahead(err);
        else try { last = await put(); } catch (err2) { next = ahead(err2); }
      }
      off = next; it.progress = off / it.file.size; render();
    }
    it.att = last;
  }
  async function uploadAll(ch, list) {
    for (const step of planUploads(list)) await (step.big ? sendBig(ch, step.big) : sendBatch(ch, step.items));
  }
  app.addSendTransform(async (draft) => {
    const ch = draft.channelId ?? app.state.channelId;
    if (!items.length || channelId !== ch) return draft;
    const mine = items.slice(); // a channel change during the awaits clears `items`; this send still attaches exactly these
    sending = mine;
    const todo = mine.filter((it) => !it.att);
    if (todo.length) {
      uploading = true; render();
      try {
        await uploadAll(ch, todo);
      } finally { uploading = false; for (const it of todo) it.progress = 0; render(); }
    }
    draft.body = { ...(draft.body || {}), attachment_ids: [...(draft.body?.attachment_ids || []), ...idsOf(mine)] };
    return draft;
  });
  app.on('message-sent', () => { // drop the sent items only; files added since in another channel stay
    const gone = new Set(sending || items);
    for (const it of gone) if (it.url) URL.revokeObjectURL(it.url);
    items = items.filter((it) => !gone.has(it)); sending = null;
    if (!items.length) channelId = null;
    render();
  });
  app.on('send-failed', (err) => { if (err?.error === 'invalid_attachments') for (const it of sending || items) it.att = null; sending = null; }); // expired: upload again on retry
  app.on('channel-selected', (id) => { if (dropsPending(id ?? app.state.channelId, channelId)) reset(); });
  app.on('logout', reset);

  /* rendering */
  app.addMessageDecorator((message, { after }) => {
    const list = Array.isArray(message.attachments) ? message.attachments : [];
    const box = h('div', { class: 'up-list' });
    for (const att of list) {
      const url = safeUrl(att.url);
      if (!url) continue;
      if (isImage(att)) {
        box.append(h('a', { class: 'up-image', href: url, target: '_blank', rel: 'noopener noreferrer', title: att.filename },
          h('img', { src: url, alt: att.filename, loading: 'lazy' })));
      } else {
        box.append(h('div', { class: 'up-card' },
          h('span', { class: 'up-ico', 'aria-hidden': 'true' }, app.icon('file')),
          h('span', { class: 'up-meta' }, h('span', { class: 'up-name' }, att.filename), h('span', { class: 'up-size' }, formatSize(att.size))),
          h('a', { class: 'btn', href: url, download: att.filename, rel: 'noopener noreferrer' }, 'Download')));
      }
    }
    if (box.childNodes.length) after.append(box);
  });
}
