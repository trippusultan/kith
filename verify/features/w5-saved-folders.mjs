// Acceptance check for FEATURES.md 3.18.6: folders for saved messages.
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../../server/index.js';
import { assert, tmpDir, rmDir, world } from './_kit.mjs';

const dir = tmpDir('saved-folders');
const dbFile = path.join(dir, 'kith.db');
const FEATURES = ['dms', 'moderation', 'overwrites', 'inbox'];
let app; let w;
try {
  app = createApp({ dbFile, dataDir: path.join(dir, 'data'), features: FEATURES });
  w = await world(app);
  let { call } = w;
  const alice = await w.reg('alice'); const bob = await w.reg('bob');
  const g = await w.guild(alice, 'Porch', bob);
  const as = (u) => ({ token: u.token });
  const post = async (u, content) => (await call('POST', `/api/channels/${g.general.id}/messages`, { ...as(u), body: { content } })).body;
  const save = (u, m) => call('PUT', `/api/users/@me/saved/${g.general.id}/${m.id}`, as(u));
  const saved = async (u) => (await call('GET', '/api/users/@me/saved', as(u))).body;
  const folders = async (u) => (await call('GET', '/api/users/@me/saved-folders', as(u))).body;
  const mkFolder = (u, name) => call('POST', '/api/users/@me/saved-folders', { ...as(u), body: { name } });
  const move = (u, m, folderId) => call('PATCH', `/api/users/@me/saved/${m.id}`, { ...as(u), body: { folder_id: folderId } });
  const events = (u, t) => w.seen((e) => e.t === t && Array.isArray(e.user_ids) && e.user_ids.map(String).includes(u.id));
  await w.stream(alice); await w.stream(bob);

  const soup = await post(bob, 'the soup recipe');
  const bread = await post(bob, 'the bread recipe');
  assert.equal((await save(alice, soup)).status, 204);
  assert.equal((await save(alice, bread)).status, 204);
  assert.deepEqual((await saved(alice)).map((m) => m.saved_folder_id), [null, null], 'saved messages start unfiled');
  assert.deepEqual(await folders(alice), [], 'no folders at first');

  // ---- names ----
  for (const [name, error] of [['', 'invalid_name'], ['   ', 'invalid_name'], [7, 'invalid_name'], [null, 'invalid_name'], ['x'.repeat(41), 'invalid_name']]) {
    assert.equal((await mkFolder(alice, name)).body?.error, error, JSON.stringify(name));
  }
  let r = await mkFolder(alice, '  Recipes   to   try ');
  assert.equal(r.status, 201);
  const recipes = r.body;
  assert.equal(recipes.name, 'Recipes to try', 'trimmed, inner spaces made one');
  assert.equal((await mkFolder(alice, 'recipes TO try')).body?.error, 'folder_exists', 'unique ignoring case');
  assert.equal((await mkFolder(bob, 'Recipes to try')).status, 201, 'bob may have his own of that name');
  const later = (await mkFolder(alice, 'Later')).body;
  assert.deepEqual((await folders(alice)).map((f) => f.name), ['Later', 'Recipes to try'], 'listed by name');
  assert.deepEqual((await folders(bob)).map((f) => f.name), ['Recipes to try'], 'each sees only their own');
  assert.equal(events(alice, 'SAVED_FOLDERS_UPDATE').at(-1).d.folders.length, 2, 'alice hears of her folders');
  assert.ok(w.seen((e) => e.t === 'SAVED_FOLDERS_UPDATE' || e.t === 'SAVED_UPDATE').every((e) => e.user_ids?.length === 1 && !e.guild_id), 'to her alone');
  assert.equal((await w.stream(bob)).ready.d.saved_folders.length, 1, 'bob\'s READY has his folder');
  assert.deepEqual((await w.stream(alice)).ready.d.saved_folders.map((f) => f.id).sort(), [recipes.id, later.id].sort(), 'alice\'s READY has hers');

  // ---- rename ----
  assert.equal((await call('PATCH', `/api/users/@me/saved-folders/${recipes.id}`, { ...as(alice), body: { name: 'Later' } })).body?.error, 'folder_exists');
  r = await call('PATCH', `/api/users/@me/saved-folders/${recipes.id}`, { ...as(alice), body: { name: 'recipes' } });
  assert.equal(r.body.name, 'recipes');
  assert.equal((await call('PATCH', `/api/users/@me/saved-folders/${recipes.id}`, { ...as(alice), body: { name: 'Recipes' } })).body.name, 'Recipes', 'a change of case is fine');
  assert.equal((await call('PATCH', `/api/users/@me/saved-folders/${recipes.id}`, { ...as(bob), body: { name: 'mine now' } })).status, 404, 'bob cannot rename alice\'s');
  assert.equal((await call('DELETE', `/api/users/@me/saved-folders/${recipes.id}`, as(bob))).status, 404, 'or delete it');

  // ---- moving ----
  r = await move(alice, soup, recipes.id);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { message_id: soup.id, folder_id: recipes.id });
  assert.equal(events(alice, 'SAVED_UPDATE').at(-1).d.folder_id, recipes.id);
  assert.equal((await saved(alice)).find((m) => m.id === soup.id).saved_folder_id, recipes.id, 'the message lists its folder');
  assert.equal((await move(alice, soup, (await folders(bob))[0].id)).status, 404, 'not into bob\'s folder');
  assert.equal((await move(alice, soup, 'nope')).status, 404, 'not into no folder');
  assert.equal((await move(alice, soup, 5)).body?.error, 'invalid_folder');
  assert.equal((await call('PATCH', `/api/users/@me/saved/${soup.id}`, { ...as(alice), body: {} })).body?.error, 'invalid_folder', 'the folder must be given');
  const unsavedOne = await post(bob, 'never saved');
  assert.equal((await move(alice, unsavedOne, later.id)).status, 404, 'only a saved message moves');
  assert.equal((await move(bob, soup, null)).status, 404, 'bob has not saved it');
  assert.equal((await move(alice, bread, later.id)).status, 200);
  assert.equal((await move(alice, bread, null)).body.folder_id, null, 'back out of a folder');
  assert.equal((await saved(alice)).find((m) => m.id === bread.id).saved_folder_id, null);
  assert.equal((await save(alice, soup)).status, 204);
  assert.equal((await saved(alice)).find((m) => m.id === soup.id).saved_folder_id, recipes.id, 'saving again keeps the folder');

  // ---- unsave and save again starts unfiled ----
  await move(alice, bread, later.id);
  assert.equal((await call('DELETE', `/api/users/@me/saved/${bread.id}`, as(alice))).status, 204);
  await save(alice, bread);
  assert.equal((await saved(alice)).find((m) => m.id === bread.id).saved_folder_id, null, 'a fresh save is unfiled');

  // ---- deleting a folder unfiles, never unsaves ----
  assert.equal((await call('DELETE', `/api/users/@me/saved-folders/${recipes.id}`, as(alice))).status, 204);
  const after = await saved(alice);
  assert.deepEqual(after.map((m) => m.id).sort(), [soup.id, bread.id].sort(), 'both still saved');
  assert.equal(after.find((m) => m.id === soup.id).saved_folder_id, null, 'and the soup is unfiled');
  assert.deepEqual((await folders(alice)).map((f) => f.name), ['Later']);
  assert.equal((await call('DELETE', `/api/users/@me/saved-folders/${recipes.id}`, as(alice))).status, 404, 'already gone');

  // ---- the cap ----
  for (let i = (await folders(alice)).length; i < 50; i++) assert.equal((await mkFolder(alice, 'f' + i)).status, 201);
  assert.equal((await mkFolder(alice, 'one too many')).body?.error, 'limit_reached');

  // ---- a database from before folders: saved messages carry over unfiled ----
  await move(alice, soup, later.id);
  await w.closeStreams(); app.close(); app = null;
  const raw = new DatabaseSync(dbFile);
  raw.exec(`PRAGMA foreign_keys = OFF;
    CREATE TABLE old_saved (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      saved_at INTEGER NOT NULL, PRIMARY KEY (user_id, message_id));
    INSERT INTO old_saved SELECT user_id, message_id, saved_at FROM saved_messages;
    DROP TABLE saved_messages; ALTER TABLE old_saved RENAME TO saved_messages; DROP TABLE saved_folders;`);
  assert.equal(raw.prepare('PRAGMA table_info(saved_messages)').all().some((c) => c.name === 'folder_id'), false, 'the old shape, without folders');
  raw.close();
  app = createApp({ dbFile, dataDir: path.join(dir, 'data'), features: FEATURES });
  w = await world(app); call = w.call;
  const carried = await saved(alice);
  assert.deepEqual(carried.map((m) => m.id).sort(), [soup.id, bread.id].sort(), 'saved messages carry over');
  assert.ok(carried.every((m) => m.saved_folder_id === null), 'unfiled');
  assert.equal((await mkFolder(alice, 'Fresh')).status, 201, 'and folders work');
  assert.equal((await move(alice, soup, (await folders(alice))[0].id)).status, 200);

  console.log('saved folders check passed');
} finally {
  await w?.closeStreams();
  app?.close?.();
  rmDir(dir);
}
