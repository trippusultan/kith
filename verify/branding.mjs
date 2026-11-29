// Fails if any shipped Parley file names or styles itself after another product.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assert } from './lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BANNED = new RegExp(['disc' + 'ord', 'wum' + 'pus', 'blur' + 'ple', '5865' + 'f2'].join('|'), 'i');

// positive control: the matcher must catch the banned words
assert.ok(BANNED.test('Join our ' + 'Disc' + 'ord') && BANNED.test('color: #5865' + 'F2'));
assert.ok(!BANNED.test('Parley'));
assert.ok(!BANNED.test('Kith'));

let files = 0; const hits = [];
const walk = (d) => { if (!fs.existsSync(d)) return; for (const e of fs.readdirSync(d, { withFileTypes: true })) {
  const p = path.join(d, e.name);
  if (e.isDirectory()) walk(p);
  else { files++; fs.readFileSync(p, 'utf8').split('\n').forEach((l, i) => { if (BANNED.test(l)) hits.push(`${path.relative(root, p)}:${i + 1}`); }); }
} };
for (const d of ['server', 'client', 'test']) walk(path.join(root, d));
for (const f of ['package.json', 'README.md']) if (fs.existsSync(path.join(root, f))) { files++; if (BANNED.test(fs.readFileSync(path.join(root, f), 'utf8'))) hits.push(f); }
assert.deepEqual(hits, [], 'other-product branding found');
assert.ok(files >= 10, 'expected the app sources to exist, scanned ' + files);
console.log(`branding clean (${files} files)`);
