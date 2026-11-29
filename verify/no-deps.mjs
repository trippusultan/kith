// Fails if Parley declares a dependency, has node_modules, or imports anything but node: builtins and relative files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assert } from './lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPEC = /\bimport\s*(?:[^'"()]*?\bfrom\s*)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\bexport\s[^'"]*?\bfrom\s*['"]([^'"]+)['"]/g;
const bad = (src) => [...src.matchAll(SPEC)].map((m) => m[1] ?? m[2] ?? m[3]).filter((s) => !s.startsWith('node:') && !s.startsWith('./') && !s.startsWith('../'));

// positive control: the scanner must catch a package import
assert.deepEqual(bad("import x from 'lodash';\nimport('left-pad');\nimport fs from 'node:fs';\nimport './a.js';"), ['lodash', 'left-pad']);

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies']) assert.ok(!pkg[k] || !Object.keys(pkg[k]).length, 'package.json has ' + k);
assert.ok(!fs.existsSync(path.join(root, 'node_modules')), 'node_modules exists');

let files = 0;
const walk = (d) => { if (!fs.existsSync(d)) return; for (const e of fs.readdirSync(d, { withFileTypes: true })) {
  const p = path.join(d, e.name);
  if (e.isDirectory()) walk(p);
  else if (p === fileURLToPath(import.meta.url)) continue; // holds the positive-control strings
  else if (/\.(m?js|html)$/.test(e.name)) { files++; const b = bad(fs.readFileSync(p, 'utf8')); assert.deepEqual(b, [], path.relative(root, p) + ' imports ' + b.join(', ')); }
} };
for (const d of ['server', 'client', 'test', 'verify']) walk(path.join(root, d));
assert.ok(files >= 10, 'expected the app sources to exist, scanned ' + files);
console.log(`no deps verified (${files} files)`);
