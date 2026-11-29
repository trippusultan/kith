// Server-sent-events gateway. EventSource reconnects by itself; the server then sends a fresh READY.
export function connectGateway({ baseUrl = '', token, EventSource = globalThis.EventSource, onDispatch, onHello, onError } = {}) {
  const es = new EventSource(`${baseUrl}/gateway?token=${encodeURIComponent(token)}`);
  let closed = false;
  es.onmessage = (ev) => {
    if (closed) return;
    let frame;
    try { frame = JSON.parse(ev.data); } catch { return; }
    if (!frame || typeof frame !== 'object') return;
    if (frame.op === 10) onHello?.(frame.d);
    else if (frame.op === 0) onDispatch?.(frame.t, frame.d);
  };
  // readyState 2 (CLOSED) means the browser gave up for good; 0 means it is retrying.
  es.onerror = (ev) => { if (!closed) onError?.(ev, es.readyState); };
  return {
    close() {
      closed = true;
      es.onmessage = null;
      es.onerror = null;
      es.close();
    },
  };
}
