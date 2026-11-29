import test from 'node:test';
import assert from 'node:assert/strict';
import { safeMedia, settingsOf, cropRect, validateDraft, FIELD_OF, install } from '../../../client/features/guildsettings.js';

const ID = 'a'.repeat(32);

test('safeMedia accepts only guild-media urls', () => {
  assert.equal(safeMedia(`/api/guild-media/${ID}`), `/api/guild-media/${ID}`);
  for (const bad of [null, undefined, 5, `/api/profile-media/${ID}`, `https://evil.test/api/guild-media/${ID}`, `/api/guild-media/${ID}?x=1`, '/api/guild-media/xyz', `javascript:/api/guild-media/${ID}`]) assert.equal(safeMedia(bad), null);
});

test('settingsOf normalises odd guild objects', () => {
  assert.deepEqual(settingsOf(null), { icon_url: null, banner_url: null, description: null });
  assert.deepEqual(settingsOf({ icon_url: `/api/guild-media/${ID}`, banner_url: 'http://x', description: '' }), { icon_url: `/api/guild-media/${ID}`, banner_url: null, description: null });
  assert.equal(settingsOf({ description: 'hello' }).description, 'hello');
});

test('cropRect centres the largest rectangle of the ratio', () => {
  assert.deepEqual(cropRect(200, 100, 1), { sx: 50, sy: 0, sw: 100, sh: 100 });
  assert.deepEqual(cropRect(100, 200, 1), { sx: 0, sy: 50, sw: 100, sh: 100 });
  assert.deepEqual(cropRect(900, 900, 3), { sx: 0, sy: 300, sw: 900, sh: 300 });
  assert.deepEqual(cropRect(960, 320, 3), { sx: 0, sy: 0, sw: 960, sh: 320 });
  assert.equal(cropRect(0, 10, 1), null);
  const r = cropRect(1, 1, 3); assert.ok(r.sw >= 1 && r.sh >= 1);
});

test('validateDraft checks the name only when renaming is offered, and the description length', () => {
  assert.deepEqual(validateDraft({ name: '', description: 'x' }, false), {});
  assert.ok(validateDraft({ name: '  ', description: '' }, true).name);
  assert.ok(validateDraft({ name: 'n'.repeat(101), description: '' }, true).name);
  assert.deepEqual(validateDraft({ name: 'ok', description: 'x'.repeat(300) }, true), {});
  assert.ok(validateDraft({ name: 'ok', description: 'x'.repeat(301) }, true).description);
});

test('helpers and exports', () => {
  assert.equal(FIELD_OF.invalid_settings, 'description');
  assert.equal(typeof install, 'function');
});
