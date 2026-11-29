// The first load on a slow link: node verify/w14-load.mjs
// Every feature module and stylesheet is held back DELAY ms, as a far CDN edge would. A loader that waits for each feature
// before asking for the next pays DELAY per feature; one that asks for all of them at once pays it about once.
// Control: the same page with the network forced to one feature request at a time must be slower than the bound,
// so a pass is the loader's doing, not a lenient bound.
import { start, assert, DESKTOP } from './w5-browser.mjs';

const DELAY = 150;
const env = await start();
const { call } = env;

async function load(token, { serial }) {
  const seen = []; // [start, end] per feature request
  let chain = Promise.resolve();
  let t0 = 0;
  const p = await env.page(DESKTOP, {
    token,
    before: async (page) => {
      await page.route(/\/features\/[A-Za-z0-9_-]+\.(js|css)$/, async (route) => {
        const go = async () => {
          const s = Date.now() - t0;
          await new Promise((r) => setTimeout(r, DELAY));
          seen.push([s, Date.now() - t0]);
          await route.continue();
        };
        if (serial) { const run = chain.then(go); chain = run.catch(() => {}); await run; } else await go();
      });
      t0 = Date.now();
    },
  });
  await p.waitForSelector('.app .main-head', { timeout: 60000 });
  // ready: the shell is drawn and every feature has registered (its stylesheet is in the page)
  await p.waitForFunction(() => document.querySelectorAll('link[rel=stylesheet][href*="/features/"]').length >= 30, null, { timeout: 60000 });
  const ms = Date.now() - t0;
  let peak = 0;
  for (const [s] of seen) peak = Math.max(peak, seen.filter(([a, b]) => a <= s && s < b).length);
  await p.context().close();
  return { ms, requests: seen.length, peak };
}

try {
  const me = (await call('POST', '/api/auth/register', { body: { username: 'w14_load', password: 'w14password1' } })).body;
  await call('POST', '/api/guilds', { token: me.token, body: { name: 'Load Test' } });
  const features = (await call('GET', '/features.json')).body.length;
  const serialCost = features * DELAY;
  const bound = Math.round(serialCost / 3);

  const fast = await load(me.token, { serial: false });
  const slow = await load(me.token, { serial: true });
  console.log(`features ${features}, serial cost ${serialCost} ms, bound ${bound} ms`);
  console.log(`loader: ${fast.ms} ms, ${fast.requests} feature requests, ${fast.peak} at once | control (one at a time): ${slow.ms} ms`);
  assert.ok(slow.ms > bound, `control: one request at a time must miss the bound (${slow.ms} <= ${bound}), or the bound proves nothing`);
  assert.ok(fast.requests >= features, `every feature was fetched (${fast.requests})`);
  assert.ok(fast.peak >= 10, `feature files are fetched side by side (peak ${fast.peak} at once)`);
  assert.ok(fast.ms < bound, `ready in ${fast.ms} ms, under ${bound} ms`);
  assert.deepEqual(env.errors, [], 'no page errors');
  console.log('w14 load passed');
} finally {
  await env.close();
}
