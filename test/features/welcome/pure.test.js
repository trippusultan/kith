import test from 'node:test';
import assert from 'node:assert/strict';
import { PHRASES, joinPhrase, screenOf, shouldGreet, screenChoices, systemChoices, validateDraft, toBody, install } from '../../../client/features/welcome.js';

test('joinPhrase picks one of five phrasings by message id, stable and BigInt-safe', () => {
  assert.equal(PHRASES.length, 5);
  assert.ok(PHRASES.every((p) => p.includes('{name}')));
  const seen = new Set();
  for (let i = 0; i < 5; i++) { const p = joinPhrase(String(7348772193177600n + BigInt(i)), 'dave'); seen.add(p.before + '|' + p.after); assert.equal(p.name, 'dave'); }
  assert.equal(seen.size, 5);
  assert.deepEqual(joinPhrase('12345678901234567890', 'x'), joinPhrase('12345678901234567890', 'x'));
  assert.deepEqual(joinPhrase('nope', 'x'), joinPhrase('0', 'x'));
  assert.equal(joinPhrase(undefined, null).name, '');
});

test('screenOf normalises odd payloads', () => {
  assert.deepEqual(screenOf(null), { enabled: false, description: '', channels: [] });
  assert.deepEqual(screenOf({ welcome_screen: { enabled: 'yes', channels: 'x' } }), { enabled: false, description: '', channels: [] });
  assert.deepEqual(screenOf({ welcome_screen: { enabled: true, description: 'hi', channels: [{ channel_id: 'a', description: 'd' }, { channel_id: 5 }, null] } }),
    { enabled: true, description: 'hi', channels: [{ channel_id: 'a', description: 'd', emoji: null }] });
});

test('shouldGreet: new guild, screen on, not the owner', () => {
  const d = { guild: { id: 'g', owner_id: 'o' }, welcome_screen: { enabled: true, channels: [] } };
  assert.equal(shouldGreet(d, 'me', new Set()), true);
  assert.equal(shouldGreet(d, 'o', new Set()), false, 'owner creating the guild');
  assert.equal(shouldGreet(d, 'me', new Set(['g'])), false, 'already known');
  assert.equal(shouldGreet({ guild: d.guild, welcome_screen: { enabled: false } }, 'me', new Set()), false);
  assert.equal(shouldGreet(null, 'me', new Set()), false);
  assert.equal(shouldGreet({}, 'me', new Set()), false);
});

test('channel choices are filtered by guild and type and ordered by position', () => {
  const cs = [{ id: '3', guild_id: 'g', type: 'forum', position: 2, name: 'f' }, { id: '1', guild_id: 'g', type: 'text', position: 1, name: 'b' }, { id: '2', guild_id: 'g', type: 'voice', position: 0, name: 'v' },
    { id: '4', guild_id: 'h', type: 'text', position: 0, name: 'o' }, { id: '5', guild_id: 'g', type: 'announcement', position: 3, name: 'n' }];
  assert.deepEqual(screenChoices(cs, 'g').map((c) => c.id), ['1', '3', '5']);
  assert.deepEqual(systemChoices(cs, 'g').map((c) => c.id), ['1', '5']);
});

test('validateDraft and toBody', () => {
  assert.deepEqual(validateDraft({ description: 'x'.repeat(140), channels: [{ channel_id: 'a', description: 'd' }] }), {});
  assert.ok(validateDraft({ description: 'x'.repeat(141), channels: [] }).description);
  const e = validateDraft({ description: '', channels: [{ channel_id: '', description: 'd' }, { channel_id: 'a', description: '' }, { channel_id: 'a', description: 'd' }, { channel_id: 'b', description: 'x'.repeat(51) }] });
  assert.deepEqual(Object.keys(e).sort(), ['channel0', 'channel1', 'channel2', 'channel3']);
  assert.ok(validateDraft({ description: '', channels: Array.from({ length: 6 }, (_, i) => ({ channel_id: 'c' + i, description: 'd' })) }).channels);
  assert.deepEqual(toBody({ enabled: 1, description: ' hi ', channels: [{ channel_id: 'a', description: ' d ', emoji: ' ' }, { channel_id: 'b', description: 'e', emoji: '👋' }] }),
    { welcome_screen: { enabled: true, description: 'hi', channels: [{ channel_id: 'a', description: 'd', emoji: null }, { channel_id: 'b', description: 'e', emoji: '👋' }] } });
});

test('install is exported', () => assert.equal(typeof install, 'function'));
