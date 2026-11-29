import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBus } from './bus.js';
import { openStore, newId } from './store.js';
import { createAuth } from './auth.js';
import { createRestHandler, createHooks, HttpError } from './rest.js';
import { createGateway } from './gateway.js';

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'client');
export const SECURITY = {
  'content-security-policy': "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2' };

function serveStatic(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
  if (urlPath.includes('\0')) { res.writeHead(400).end(); return; }
  const file = path.resolve(clientDir, '.' + (urlPath === '/' ? '/index.html' : urlPath));
  if (!file.startsWith(clientDir + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }).end('not found'); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'x-content-type-options': 'nosniff', ...SECURITY });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}


const here = path.dirname(fileURLToPath(import.meta.url));
const featureDir = path.join(here, 'features');
const jsNames = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3)).sort() : []);

// Server features are preloaded here so createApp can stay synchronous. A file that fails to import is
// remembered and only throws when that feature is asked for by name (one broken file must not take every app down).
const serverFeatureNames = new Set(jsNames(featureDir));
const featureModules = new Map(); // name -> { setup } | { error }
for (const name of [...serverFeatureNames]) {
  try { featureModules.set(name, await import(pathToFileURL(path.join(featureDir, name + '.js')).href)); } catch (error) {
    console.error(`parley: feature ${name} failed to load:`, error && error.message);
    featureModules.set(name, { error });
  }
}

function resolveFeatures(wanted) {
  if (wanted === undefined) return [...featureModules].filter(([, m]) => typeof m.setup === 'function').map(([name, m]) => ({ name, setup: m.setup }));
  return wanted.map((item) => {
    if (item && typeof item === 'object') return item;
    const mod = featureModules.get(item);
    if (!mod) throw new Error(`unknown feature ${item}`);
    if (mod.error) throw mod.error;
    return { name: item, setup: mod.setup };
  });
}

export function createApp({ dbFile = 'parley.db', dataDir, features, config = {} } = {}) {
  const list = resolveFeatures(features);
  const inMemory = dbFile === ':memory:' || dbFile === '';
  const ownedDataDir = !dataDir && inMemory; // a temp dir we must remove again on close
  dataDir = dataDir ?? (inMemory ? fs.mkdtempSync(path.join(os.tmpdir(), 'parley-data-')) : path.join(path.dirname(path.resolve(dbFile)), 'parley-data'));
  fs.mkdirSync(dataDir, { recursive: true });

  const store = openStore(dbFile);
  const bus = createBus();
  const auth = createAuth(store);
  const hooks = createHooks();
  const rest = createRestHandler({ store, auth, bus, hooks, trustProxy: config.trustProxy === true });
  const gateway = createGateway({ store, auth, bus, hooks, canView: (userId, channel) => rest.helpers.canView(userId, channel) });
  rest.helpers.isConnected = (userId) => gateway.connectionCount(userId) > 0;
  try {
    for (const feature of list) {
      if (typeof feature.setup !== 'function') throw new Error(`feature ${feature.name} has no setup function`);
      feature.setup({
        db: store.db, store, bus, auth, config: config[feature.name] ?? {}, dataDir, newId, HttpError, hooks, helpers: rest.helpers,
      });
    }
  } catch (err) {
    gateway.close(); store.close();
    if (ownedDataDir) fs.rmSync(dataDir, { recursive: true, force: true });
    throw err;
  }

  const enabled = new Set(list.map((f) => f.name));
  // Client features run when their server feature is enabled, or when there is no server file of that name.
  const featuresJson = () => JSON.stringify(jsNames(path.join(clientDir, 'features')).filter((n) => enabled.has(n) || !serverFeatureNames.has(n)));

  // Sites allowed to call this server from another origin (a copy of the client hosted elsewhere): exact origins only.
  // Sign-in rides in a bearer token, not a cookie, so no credentials mode is involved.
  const corsOrigins = new Set((Array.isArray(config.corsOrigins) ? config.corsOrigins : []).filter((o) => typeof o === 'string'));
  const server = http.createServer(async (req, res) => {
    try {
      if (corsOrigins.size) {
        res.setHeader('vary', 'origin');
        const origin = req.headers.origin;
        if (origin && corsOrigins.has(origin)) {
          res.setHeader('access-control-allow-origin', origin);
          res.setHeader('access-control-expose-headers', 'retry-after');
          if (req.method === 'OPTIONS') {
            res.writeHead(204, {
              'access-control-allow-methods': 'GET, HEAD, POST, PUT, PATCH, DELETE',
              'access-control-allow-headers': 'authorization, content-type',
              'access-control-max-age': '600',
            });
            res.end();
            return;
          }
        }
      }
      if (gateway.handle(req, res)) return;
      if (await rest(req, res)) return;
      if (new URL(req.url, 'http://x').pathname === '/features.json' && (req.method === 'GET' || req.method === 'HEAD')) {
        const json = featuresJson();
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY, 'content-length': Buffer.byteLength(json) });
        res.end(req.method === 'HEAD' ? undefined : json);
        return;
      }
      serveStatic(req, res);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal', message: 'Internal error' }));
    }
  });
  // Node ends a request after 5 minutes, too soon for attachments on a phone link: in 30 minutes one 67 MB file
  // needs about 0.3 Mbit/s and a full send of four about 1.2 Mbit/s
  server.requestTimeout = 30 * 60 * 1000;
  let closed = false;
  return {
    server, store, bus, dataDir,
    close() {
      if (closed) return;
      closed = true;
      gateway.close(); server.close(); server.closeAllConnections(); store.close();
      if (ownedDataDir) fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  const app = createApp({
    dbFile: process.env.DB_FILE || 'parley.db', dataDir: process.env.DATA_DIR || undefined,
    config: process.env.PARLEY_CONFIG ? JSON.parse(process.env.PARLEY_CONFIG) : {},
  });
  app.server.listen(port, () => console.log(`Kith on http://localhost:${port}`));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { app.close(); process.exit(0); });
}
