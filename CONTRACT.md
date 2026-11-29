# Kith core contract (revision 2)

Kith is an original group-chat app: servers ("guilds"), text channels, realtime messages, members, presence and typing. Its own server, its own web client, no third-party code, assets or branding, and zero npm dependencies.

Runtime: Node.js 24 (ES modules, `"type": "module"`). Standard library only: `node:http`, `node:sqlite`, `node:crypto`, `node:events`, `node:test`, `node:assert`. Browser client: plain HTML, CSS and ES modules, no build step, no frameworks.

## Module interfaces (server)

All server modules are ES modules under `server/`. Every function below is a named export with exactly this signature.

### `server/bus.js`
`createBus()` returns an `EventEmitter`. REST publishes and the gateway subscribes to one event name, `'dispatch'`, whose payload is
`{ t: <EVENT_NAME>, d: <object>, guild_id?: <string>, user_ids?: <string[]> }`. Exactly one of `guild_id` or `user_ids` is set: `guild_id` means "every connected member of that guild", `user_ids` means "exactly these users".

### `server/store.js`
`newId()` returns a unique, time-ordered decimal string id (strictly increasing within a process).
`openStore(file)` opens or creates a SQLite database (`':memory:'` allowed) and returns an object with these methods. All are synchronous. Returned objects use the shapes in "Object shapes".
- `createUser({ username, passwordHash })` → `user`; throws an `Error` with `code = 'USERNAME_TAKEN'` if the name exists (case-insensitive).
- `getUserByUsername(username)` → `{ id, username, password_hash }` or `null` (case-insensitive match).
- `getUser(id)` → `user` or `null`.
- `createSession(userId)` → `token` (random, at least 32 bytes of entropy, hex or base64url).
- `getSessionUser(token)` → `user` or `null`.
- `createGuild({ name, ownerId })` → `guild`. Also adds the owner as a member and creates a first text channel named `general` at position 0.
- `getGuild(id)` → `guild` or `null`.
- `listGuildsForUser(userId)` → `guild[]` ordered by join time.
- `isMember(guildId, userId)` → `boolean`.
- `addMember(guildId, userId)` → `true` if added, `false` if already a member.
- `listMembers(guildId)` → `member[]` ordered by join time.
- `getMember(guildId, userId)` → `member` or `null`.
- `createChannel({ guildId, name })` → `channel` with `position` = current channel count.
- `getChannel(id)` → `channel` or `null`.
- `listChannels(guildId)` → `channel[]` ordered by position.
- `createInvite({ guildId, creatorId })` → `{ code, guild_id }`; `code` is 8 to 12 characters of `[A-Za-z0-9]`.
- `getInvite(code)` → `{ code, guild_id }` or `null`.
- `createMessage({ channelId, authorId, content })` → `message`.
- `getMessage(id)` → `message` or `null`.
- `listMessages(channelId, { before, limit })` → `message[]`, newest first, at most `limit` (default 50, max 100), only ids `< before` when `before` is given.
- `updateMessage(id, content)` → `message` with `edited_at` set.
- `deleteMessage(id)` → `boolean`.
- `close()`.

### `server/auth.js`
`createAuth(store)` returns:
- `register(username, password)` → `{ token, user }`. Validates (see "Validation"); throws `HttpError` (below) 400 or 409.
- `login(username, password)` → `{ token, user }`; throws `HttpError` 401 `invalid_credentials` on any mismatch.
- `userFromToken(token)` → `user` or `null` (never throws). Synchronous; `register` and `login` may return Promises.
Passwords are hashed with `crypto.scrypt` and a per-user random salt, compared with `crypto.timingSafeEqual`.

`HttpError` is exported from `server/rest.js`: `class HttpError extends Error { constructor(status, error, message) }` with fields `status`, `error` (a snake_case code) and `message`.

### `server/rest.js`
`createRestHandler({ store, auth, bus })` returns `async (req, res) => boolean`. It returns `false` without writing anything when `req.url` does not start with `/api/`, otherwise it fully handles the request and returns `true`.

### `server/gateway.js`
`createGateway({ store, auth, bus })` returns `{ handle(req, res) → boolean, connectionCount(userId) → number, close() }`. `handle` returns `false` without writing anything when the path is not `/gateway` or `/gateway/ops`. The gateway only uses these store methods: `getUser`, `listGuildsForUser`, `listChannels`, `listMembers`, `isMember`; and only `auth.userFromToken`.

### `server/index.js`
`createApp({ dbFile })` returns `{ server, store, bus, close() }` wiring the modules above and serving `client/` statically. Running `node server/index.js` listens on `PORT` (default 3000) with `DB_FILE` (default `parley.db`).

## Object shapes

- `user`: `{ id, username }`
- `guild`: `{ id, name, owner_id }`
- `channel`: `{ id, guild_id, name, position }`
- `member`: `{ user: user, joined_at }` (ISO 8601 string)
- `message`: `{ id, channel_id, guild_id, author: user, content, created_at, edited_at }` (ISO 8601 strings; `edited_at` is `null` until edited)

## REST API

JSON in and out (`content-type: application/json`). Every route except register and login needs `Authorization: Bearer <token>`; a missing or unknown token gives 401. Request bodies over 64 KB give 413; a body that is not valid JSON gives 400 `invalid_json`. Errors are `{ "error": "<snake_case_code>", "message": "<human text>" }`.

| Method and path | Body | Success | Rules and side effects |
|---|---|---|---|
| POST `/api/auth/register` | `{ username, password }` | 201 `{ token, user }` | 400 `invalid_username` / `invalid_password`; 409 `username_taken` |
| POST `/api/auth/login` | `{ username, password }` | 200 `{ token, user }` | 401 `invalid_credentials` |
| GET `/api/users/@me` | | 200 `user` | |
| GET `/api/guilds` | | 200 `guild[]` | the caller's guilds |
| POST `/api/guilds` | `{ name }` | 201 `guild` | name 1 to 100 chars after trim, else 400 `invalid_name`; dispatch `GUILD_CREATE` to `user_ids: [caller]` with `d = { guild, channels, members }` |
| GET `/api/guilds/:id` | | 200 `guild` | 404 `not_found` if missing or caller is not a member |
| GET `/api/guilds/:id/channels` | | 200 `channel[]` | member only (404 otherwise) |
| POST `/api/guilds/:id/channels` | `{ name }` | 201 `channel` | owner only (403 `forbidden`); name 1 to 100 chars, lowercased, spaces become `-`; dispatch `CHANNEL_CREATE` to the guild with `d = channel` |
| GET `/api/guilds/:id/members` | | 200 `member[]` | member only |
| POST `/api/guilds/:id/invites` | | 201 `{ code, guild_id }` | member only |
| POST `/api/invites/:code` | | 200 `guild` | 404 if unknown code; joining is idempotent; on a new join dispatch `GUILD_MEMBER_ADD` to the guild with `d = { guild_id, member }` and `GUILD_CREATE` to `user_ids: [caller]` |
| GET `/api/channels/:id/messages?before=&limit=` | | 200 `message[]` newest first | member of the channel's guild only; non-integer `before`/`limit` give 400 `invalid_query` |
| POST `/api/channels/:id/messages` | `{ content }` | 201 `message` | content 1 to 2000 chars after trim, else 400 `invalid_content`; dispatch `MESSAGE_CREATE` to the guild with `d = message` |
| PATCH `/api/channels/:id/messages/:mid` | `{ content }` | 200 `message` | author only (403); 404 if not in that channel; dispatch `MESSAGE_UPDATE` with `d = message` |
| DELETE `/api/channels/:id/messages/:mid` | | 204 | author or guild owner (403 otherwise); dispatch `MESSAGE_DELETE` with `d = { id, channel_id, guild_id }` |
| POST `/api/channels/:id/typing` | | 204 | dispatch `TYPING_START` with `d = { channel_id, guild_id, user_id, timestamp }` |

Unknown `/api/` paths give 404 `not_found`; a known path with the wrong method gives 405 `method_not_allowed`.

### Validation
- username: 2 to 32 characters of `[A-Za-z0-9_.]`, unique case-insensitively.
- password: 8 to 128 characters.

## Gateway (server-sent events)

Server to client is one SSE stream; client to server is plain HTTP POST. No WebSocket.

- `GET /gateway?token=<token>` responds 401 (JSON error) for a bad token, otherwise `200 text/event-stream` and keeps the connection open. Every frame is one SSE event: `id: <seq>` then `data: <json>` then a blank line. `seq` starts at 1 per connection and increases by 1 per frame. The JSON frame is `{ op, d, s, t }` (`t` only for op 0).
  1. First frame: op `10` HELLO `{ heartbeat_interval: 25000 }`.
  2. Second frame: op `0` DISPATCH, `t = "READY"`, `d = { session_id, user, guilds: [{ ...guild, channels: channel[], members: member[] }], presences: [{ user_id, status }] }` where `presences` lists every currently online user who shares a guild with the caller (including the caller).
  3. Then every bus dispatch addressed to the caller, as op `0` with `t` = the event name and `d` = the payload. A `guild_id` dispatch goes to every open connection whose user is a member of that guild at send time.
  4. A comment line `: keepalive` every `heartbeat_interval` ms.
- `POST /gateway/ops` with `Authorization: Bearer <token>` and body `{ op: 3, d: { status } }` (PRESENCE_UPDATE) where `status` is `online`, `idle` or `dnd` returns 204 and dispatches `PRESENCE_UPDATE` (below); any other `op` gives 400 `unknown_op`; any other status gives 400 `invalid_status`; bad token gives 401.
- Presence: a user is `online` while at least one gateway connection is open. When a user's first connection opens, and when their last one closes (`offline`), dispatch `PRESENCE_UPDATE` with `d = { user_id, status }` to each of their guilds (one dispatch per guild, `guild_id` set). A later connection of an already-online user announces nothing, and the connecting user's own streams are not sent their own online announcement (their READY already lists it).
- Joins: after forwarding a `GUILD_MEMBER_ADD` whose member has an open connection, dispatch that member's `PRESENCE_UPDATE` (current status) to the guild. After forwarding a `GUILD_CREATE` (`d.guild.id`) to a user, send that user one `PRESENCE_UPDATE` per currently online member of that guild. Together these keep both sides' online dots right without reconnecting.

Dispatch event names: `READY`, `GUILD_CREATE`, `CHANNEL_CREATE`, `GUILD_MEMBER_ADD`, `MESSAGE_CREATE`, `MESSAGE_UPDATE`, `MESSAGE_DELETE`, `TYPING_START`, `PRESENCE_UPDATE`.

## Web client (`client/`)

Served at `/` by `server/index.js` (`client/index.html`). Files: `index.html`, `style.css`, `app.js` (UI and state), `api.js`, `gateway.js`.

- `client/api.js` exports `createApi({ baseUrl = '', fetch = globalThis.fetch, getToken })`, returning methods that map one-to-one to the REST table: `register(username, password)`, `login(username, password)`, `me()`, `listGuilds()`, `createGuild(name)`, `getGuild(id)`, `listChannels(guildId)`, `createChannel(guildId, name)`, `listMembers(guildId)`, `createInvite(guildId)`, `joinInvite(code)`, `listMessages(channelId, { before, limit })`, `sendMessage(channelId, content)`, `editMessage(channelId, messageId, content)`, `deleteMessage(channelId, messageId)`, `typing(channelId)`, `setPresence(status)` (POST `/gateway/ops` with `{ op: 3, d: { status } }`). Every request except register and login sends `Authorization: Bearer <getToken()>`; `listMessages` leaves out unset query parameters. Each resolves to the parsed JSON body (or `null` for 204) and rejects with an `Error` whose `status` and `error` fields come from the response on a non-2xx status.
- `client/gateway.js` exports `connectGateway({ baseUrl = '', token, EventSource = globalThis.EventSource, onDispatch, onHello })`, returning `{ close() }`. It opens `${baseUrl}/gateway?token=<urlencoded token>`, parses each message's `data` as a frame, calls `onHello(d)` for op 10 and `onDispatch(t, d)` for op 0.
- UI: a login/register screen; then a left column of guilds (plus "create guild" and "join with invite code"), a channel column for the selected guild (plus "create channel" for the owner and "copy invite"), a message pane with history (load older on scroll to top), a composer (Enter sends; typing triggers `typing()` at most once per 8 s), live updates from the gateway, inline edit/delete for own messages, and a member list with online dots. The token is kept in `localStorage`. Escape all user text (use `textContent`, never `innerHTML` with user data).

## Conventions
- No npm dependencies and no `node_modules`. Each feature keeps to its own files.
- Names: Kith only. Use no other product's name, logo, colours or assets.
- Tests use `node:test` and `node:assert/strict`, live in files named `*.test.js` under `test/`, run with `npm test` or `node --test "test/<area>/**/*.test.js"` (Node 24 does not accept a bare directory), leave no files or open handles behind, and use `':memory:'` or a temp file for SQLite.
