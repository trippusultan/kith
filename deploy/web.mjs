// Builds the client as a static site for Firebase Hosting, talking to a Kith server elsewhere.
//   node deploy/web.mjs --api https://3000-xyz.instabox.tech [--site kith] [--out dist/web]
// then: cd dist/web && firebase deploy --only hosting --project <project>
// The server must list the site's origins in its config: {"corsOrigins": ["https://kith.web.app", "https://kith.firebaseapp.com"]}.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SECURITY } from '../server/index.js';
import { resolveBase } from '../client/server.js';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
const here = path.dirname(fileURLToPath(import.meta.url));
const api = resolveBase(arg('api', ''));
if (!api || api.startsWith('http:')) { console.error('--api must be the server\'s https:// origin'); process.exit(2); }
const site = arg('site', 'kith');
if (!/^[a-z0-9-]+$/.test(site)) { console.error('--site must be a Firebase site id'); process.exit(2); }
const out = path.resolve(arg('out', path.join(here, '..', 'dist', 'web')));

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(path.join(here, '..', 'client'), path.join(out, 'public'), { recursive: true });

// the page learns where its server is from one meta tag (client/server.js reads it)
const indexFile = path.join(out, 'public', 'index.html');
const html = fs.readFileSync(indexFile, 'utf8');
const marker = /<meta charset="utf-8">\r?\n?/i;
if (!marker.test(html)) throw new Error('index.html has no <meta charset="utf-8"> to anchor the server address after');
fs.writeFileSync(indexFile, html.replace(marker, (m) => `${m}  <meta name="kith-api" content="${api}">\n`));

// the server's own security headers, with the server added where the page fetches from it
const csp = SECURITY['content-security-policy']
  .replace("connect-src 'self'", `connect-src 'self' ${api}`)
  .replace("img-src 'self'", `img-src 'self' ${api}`)
  .replace("media-src 'self'", `media-src 'self' ${api}`);
for (const d of ['connect-src', 'img-src', 'media-src']) if (!csp.includes(`${d} 'self' ${api}`)) throw new Error('CSP has no ' + d + " 'self' to extend");
const firebase = {
  hosting: {
    site, public: 'public',
    headers: [{
      source: '**',
      headers: [
        { key: 'Content-Security-Policy', value: csp },
        { key: 'X-Frame-Options', value: SECURITY['x-frame-options'] },
        // the client is unbundled modules that must match each other and the server: always revalidate
        { key: 'Cache-Control', value: 'no-cache' },
      ],
    }],
  },
};
fs.writeFileSync(path.join(out, 'firebase.json'), JSON.stringify(firebase, null, 2) + '\n');
console.log(`built ${path.relative(process.cwd(), out) || out} for ${site}.web.app -> ${api}`);
