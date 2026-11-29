// A tiny Parley bot with no dependencies (Node 24): registers /echo text:, then answers every interaction.
// Create an application in the Developer portal, add it to a guild, then run:
//   PARLEY_BOT_TOKEN=<token> PARLEY_URL=http://localhost:3000 node examples/echo-bot.mjs
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const COMMANDS = [{
  name: 'echo', description: 'Repeat text back',
  options: [{ name: 'text', description: 'What to echo', required: true }, { name: 'loud', description: 'Any value shouts it', required: false }],
}];

// Yields the parsed JSON frame of every server-sent event in a fetch response body.
export async function* frames(body) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue; // comments such as ": keepalive"
      try { yield JSON.parse(data); } catch { /* skip a frame that is not JSON */ }
    }
  }
}

export async function run({ url = 'http://localhost:3000', token, signal, log = console.log } = {}) {
  if (!token) throw new Error('Set PARLEY_BOT_TOKEN to the token from the Developer portal.');
  url = url.replace(/\/+$/, '');
  const api = (method, route, body) => fetch(url + route, {
    method, signal, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });

  const put = await api('PUT', '/api/applications/@me/commands', COMMANDS);
  if (!put.ok) throw new Error(`Registering commands failed (${put.status}): ${await put.text()}`);
  log('commands registered');

  const answer = async (d) => {
    if (d.command?.name !== 'echo') return;
    const text = String(d.options?.text ?? '');
    const res = await api('POST', `/api/channels/${encodeURIComponent(d.channel_id)}/messages`, {
      content: d.options?.loud !== undefined ? text.toUpperCase() : text, interaction_id: d.id,
    });
    if (!res.ok) log(`reply failed (${res.status})`);
  };

  // Reconnects with a growing pause; a rejected token ends the bot.
  for (let wait = 1000; !signal?.aborted; wait = Math.min(wait * 2, 30000)) {
    try {
      const res = await fetch(`${url}/gateway?token=${encodeURIComponent(token)}`, { signal, headers: { accept: 'text/event-stream' } });
      if (res.status === 401) throw new Error('The bot token was rejected.');
      if (!res.ok) throw new Error('gateway answered ' + res.status);
      for await (const f of frames(res.body)) {
        wait = 500;
        if (f.t === 'READY') log('connected as ' + f.d.user.username);
        else if (f.t === 'INTERACTION_CREATE') answer(f.d).catch((e) => log('reply error: ' + e.message));
      }
      if (!signal?.aborted) log('disconnected: stream ended');
    } catch (e) {
      if (signal?.aborted) break;
      if (/token was rejected/.test(e.message)) throw e;
      log('disconnected: ' + e.message);
    }
    if (signal?.aborted) break;
    await new Promise((r) => setTimeout(r, wait));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run({ url: process.env.PARLEY_URL, token: process.env.PARLEY_BOT_TOKEN }).catch((e) => { console.error(e.message); process.exit(1); });
}
