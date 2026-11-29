# Kith

Group chat for small groups that you run yourself. One Node.js process, one SQLite file and a plain JavaScript browser client. No npm dependencies and no build step.

Demo: [kith.web.app](https://kith.web.app). Its server runs on a free host that sleeps when idle, so the page sometimes says it can't reach the server. Try again a few minutes later.

## What's in it

- Spaces with text, voice, announcement, forum and stage channels, plus threads, direct messages and group DMs.
- Messages with replies, reactions, pins, polls, forwarding, mentions, link previews, search and a small Markdown set (spoilers, headings, lists, masked links).
- File uploads up to 67 MB, sent in 16 MiB pieces. Custom emoji, stickers and a soundboard.
- Voice, video and screen sharing, browser to browser over WebRTC.
- Roles, private channels, bans and timeouts, an audit log, AutoMod rules, invites with limits, a welcome screen and scheduled events.
- Accounts with two-factor sign-in (TOTP and backup codes), profiles, friends and blocking.
- An inbox with your recent mentions and the messages you saved, sorted into folders of your own, private notes on people, and a status line on voice channels.
- Voice and video calls in DMs and group DMs, with ringing and screen sharing.
- Scheduled messages: write now, send later, in any channel or DM. Until then only you can see them.
- Reminders on messages: come back to any message later; a card pops up when it is due, with Jump, Snooze and Done.
- Tags on messages, yours alone: label any message and find it again from the Tags panel.
- Webhooks, and bots with slash commands. `examples/echo-bot.mjs` is a working bot.
- Three themes, keyboard shortcuts and a quick switcher. On phones you can slide to open the channel list or to reply, with a haptic tick.
- Hearth, an optional membership: 4,000-character messages, 200 MB files and 1 GB of storage, custom emoji from any of your spaces in every chat, and a mark beside your name. There are no payments. Admins of a server make codes and hand them out.

## Run it

Needs Node.js 24 or newer (it uses `node:sqlite`).

```sh
npm start
```

Then open http://localhost:3000.

Settings come from the environment:

| Variable | Default | What it sets |
|---|---|---|
| `PORT` | `3000` | the HTTP port |
| `DB_FILE` | `parley.db` | the SQLite database |
| `DATA_DIR` | `parley-data` next to the database | uploaded files |
| `PARLEY_CONFIG` | `{}` | per-feature settings as JSON, for example `{"ratelimit":{"enabled":false}}` |

Opening a database made by an older version upgrades it in place.

Voice needs no setup on one machine or a LAN. To reach people across the internet, add STUN or TURN servers under `voice.iceServers` in `PARLEY_CONFIG`.

To let someone make Hearth codes, list their username under `hearth.admins`: `PARLEY_CONFIG='{"hearth":{"admins":["yourname"]}}'`. They'll find "Hearth" in their account menu. The role goes to the first account seen with that name, so register the name before you list it if anyone can sign up.

The code still says `parley` in places (file names, storage keys, `PARLEY_CONFIG`). That was the working name.

## How it's put together

| Path | What |
|---|---|
| `server/store.js`, `server/auth.js` | SQLite schema, migrations and sessions |
| `server/rest.js`, `server/gateway.js` | the JSON API and the server-sent-events gateway |
| `server/features/*.js` | one file per feature, each exporting `setup(api)`, loaded automatically |
| `client/app.js`, `client/hooks.js` | the browser app and the hooks features plug into |
| `client/features/*.js` | one file per client feature, each exporting `install(app)` |
| `CONTRACT.md`, `FEATURES.md` | the module interfaces and the spec for every feature |

A feature never edits core files. It registers routes, message hooks and UI pieces through the hooks described in `FEATURES.md` section 2.

## Tests

```sh
npm test
```

`verify/` holds slower checks: one acceptance check per feature (`node verify/features/<name>.mjs`), end-to-end runs (`node verify/e2e.mjs`, `node verify/e2e-features.mjs`) and the zero-dependency and branding checks. The browser checks (`verify/w*.mjs`) drive an installed Chrome through Playwright. Point `PLAYWRIGHT_DIR` at a folder where `playwright` is installed.

## Hosting

`node deploy/web.mjs --api <server origin>` builds the client as a static site that talks to a Kith server somewhere else. The server has to list the site's origin in `corsOrigins`. `deploy/oracle/` has a script that sets up a server on an Oracle Cloud VM with HTTPS.

## License

MIT. See [LICENSE](LICENSE).

Made by [@trippusultan](https://github.com/trippusultan).
