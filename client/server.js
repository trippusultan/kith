// Where the server lives. Empty when the page and the server share an origin (the server hosts the page itself);
// a copy of the client hosted elsewhere names the server in <meta name="kith-api" content="https://...">.

/** The server origin from the meta value: an https:// (or http://localhost) origin without a path, else '' (same origin). */
export const resolveBase = (given) => (typeof given === 'string'
  && /^(https:\/\/[a-z0-9.-]+(:\d+)?|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)\/?$/i.test(given) ? given.replace(/\/+$/, '') : '');

/** A server path (/api/..., /gateway..., /features.json) joined to the base; anything else (other sites, blob:, data:, #...) unchanged. */
export const joinApi = (base, u) => (typeof u === 'string' && base && /^\/(api\/|gateway(\/|\?|$)|features\.json$)/.test(u) ? base + u : u);

const meta = typeof document !== 'undefined' ? document.querySelector('meta[name="kith-api"]') : null;
export const API_BASE = resolveBase(meta?.getAttribute('content') || '');
export const apiUrl = (u) => joinApi(API_BASE, u);
