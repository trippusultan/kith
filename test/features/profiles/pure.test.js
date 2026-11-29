import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cropRect, validEmoji, cleanUrl, typedUrl, hostOf, normalize, mergeProfile, draftFrom, validateDraft, cleanDraft, patchFrom, safeMedia, statusText, bannerTone, SIZES,
} from '../../../client/features/profiles.js';

test('cropRect centres the largest rectangle of the ratio', () => {
  assert.deepEqual(cropRect(1000, 600, 1), { sx: 200, sy: 0, sw: 600, sh: 600 });
  assert.deepEqual(cropRect(400, 900, 1), { sx: 0, sy: 250, sw: 400, sh: 400 });
  assert.deepEqual(cropRect(900, 900, 3), { sx: 0, sy: 300, sw: 900, sh: 300 });
  assert.deepEqual(cropRect(1200, 200, 3), { sx: 300, sy: 0, sw: 600, sh: 200 });
  assert.deepEqual(cropRect(100, 100, 1), { sx: 0, sy: 0, sw: 100, sh: 100 });
  assert.equal(cropRect(0, 10, 1), null);
  for (const [w, h, r] of [[7, 5, 1], [1001, 333, 3], [3, 1, 3], [1, 1, 3], [999, 1000, 3]]) {
    const c = cropRect(w, h, r);
    assert.ok(c.sx >= 0 && c.sy >= 0 && c.sx + c.sw <= w && c.sy + c.sh <= h && c.sw >= 1 && c.sh >= 1, `${w}x${h} inside bounds`);
  }
});

test('validEmoji matches the server rule', () => {
  for (const ok of ['📚', '🛠️', '👩‍💻', '🇩🇪']) assert.equal(validEmoji(ok), true, ok);
  for (const bad of ['', 'a', 'ab', '📚📚', '1', 5, null, '📚 ']) assert.equal(validEmoji(bad), false, String(bad));
});

test('links: only absolute http(s) urls, typed addresses get https', () => {
  assert.equal(cleanUrl(' https://example.com/me '), 'https://example.com/me');
  for (const bad of ['javascript:alert(1)', 'ftp://a.example/', 'example.com', 'https://a b.example', '', 'https://a.example/' + 'p'.repeat(300), 5]) assert.equal(cleanUrl(bad), null, String(bad));
  assert.equal(typedUrl('example.com/x'), 'https://example.com/x');
  assert.equal(typedUrl('javascript:alert(1)'), 'javascript:alert(1)');
  assert.equal(cleanUrl(typedUrl('javascript:alert(1)')), null);
  assert.equal(hostOf('https://www.example.com/a?b'), 'example.com');
});

test('normalize fills every key and drops unsafe values', () => {
  const n = normalize({ user: { id: '1' }, display_name: 'A', accent_color: 'red', avatar_url: 'https://evil.example/x.png', banner_url: '/api/profile-media/' + 'a'.repeat(32), status: { text: '', emoji: null }, links: [{ label: 'x', url: 'https://a.example' }, { nope: 1 }] });
  assert.deepEqual(n, { user: { id: '1' }, display_name: 'A', bio: null, accent_color: null, pronouns: null, status: null, links: [{ label: 'x', url: 'https://a.example' }], avatar_url: null, banner_url: '/api/profile-media/' + 'a'.repeat(32) });
  assert.equal(safeMedia('/api/profile-media/../../x'), null);
  assert.deepEqual(normalize({ user: { id: '2' } }).links, []);
});

test('mergeProfile replaces the profile and keeps the user object', () => {
  const prev = normalize({ user: { id: '1', username: 'a' }, pronouns: 'she/her', avatar_url: '/api/profile-media/' + 'b'.repeat(32) });
  const next = mergeProfile(prev, { user: { id: '1' }, display_name: 'Ally' });
  assert.equal(next.display_name, 'Ally');
  assert.equal(next.pronouns, null, 'a full profile replaces the old one');
  assert.equal(next.avatar_url, null);
  assert.equal(next.user.username, 'a');
  assert.equal(mergeProfile(prev, null), prev);
  assert.equal(mergeProfile(prev, { nope: 1 }), prev);
  assert.equal(mergeProfile(undefined, { user: { id: '9' } }).user.id, '9');
});

test('draft validation mirrors the server', () => {
  const ok = draftFrom(normalize({ user: { id: '1' } }));
  assert.deepEqual(validateDraft(ok), {});
  const d = { ...ok, display_name: 'x'.repeat(33), pronouns: 'x'.repeat(41), status_emoji: 'ab', bio: 'x'.repeat(191), links: [{ label: '', url: 'https://a.example' }, { label: 'ok', url: 'javascript:1' }, { label: '', url: '' }, { label: 'x'.repeat(31), url: 'a.example' }] };
  const e = validateDraft(d);
  assert.deepEqual(Object.keys(e).sort(), ['bio', 'display_name', 'link_0', 'link_1', 'link_2', 'pronouns', 'status']);
  assert.equal(validateDraft({ ...ok, links: [{ label: 'Site', url: 'example.com' }, { label: '', url: '' }] }).link_0, undefined, 'a typed address is accepted, a blank row ignored');
  assert.equal(validateDraft({ ...ok, links: [1, 2, 3, 4].map((i) => ({ label: 'L' + i, url: 'https://a.example/' + i })) }).links, 'You can add up to 3 links.');
  assert.equal(validateDraft({ ...ok, status_text: 'x'.repeat(81) }).status, 'Use at most 80 characters.');
});

test('patchFrom sends only what changed and cleanDraft trims', () => {
  const saved = normalize({ user: { id: '1' }, display_name: 'A', bio: 'hi', status: { text: 'Reading', emoji: '📚' }, links: [{ label: 'Site', url: 'https://a.example' }], accent_color: '#112233' });
  const same = draftFrom(saved);
  assert.deepEqual(patchFrom(saved, same), {});
  assert.deepEqual(patchFrom(saved, { ...same, display_name: '  B ' }), { display_name: 'B' });
  assert.deepEqual(patchFrom(saved, { ...same, display_name: '  ', bio: '', accent: null, pronouns: ' she/her ' }), { display_name: null, bio: null, accent_color: null, pronouns: 'she/her' });
  assert.deepEqual(patchFrom(saved, { ...same, status_emoji: '', status_text: '' }), { status: null });
  assert.deepEqual(patchFrom(saved, { ...same, status_emoji: '🎧' }), { status: { text: 'Reading', emoji: '🎧' } });
  assert.deepEqual(patchFrom(saved, { ...same, links: [...same.links, { label: ' Docs ', url: 'docs.example' }, { label: '', url: '' }] }).links, [{ label: 'Site', url: 'https://a.example' }, { label: 'Docs', url: 'https://docs.example' }]);
  assert.equal(cleanDraft({ ...same, accent: 'url(x)' }).accent_color, null);
  assert.equal(statusText({ text: 'Reading', emoji: '📚' }), '📚 Reading');
  assert.equal(statusText(null), '');
});

test('bannerTone softens an average colour towards the ground tone', () => {
  assert.equal(bannerTone([0, 0, 0]), '#0d0d0d');
  assert.equal(bannerTone([255, 255, 255]), '#ababab');
  assert.match(bannerTone([200, 120, 40]), /^#[0-9a-f]{6}$/);
  assert.equal(bannerTone([-20, 300, 128]), bannerTone([0, 255, 128]), 'channels are clamped');
});

test('pictures are encoded at twice their largest display size', () => {
  assert.deepEqual(SIZES.avatar, { w: 512, h: 512, ratio: 1 });
  assert.equal(SIZES.banner.w / SIZES.banner.h, 3);
});
