// Client files check: every named file exists, parses, and uses no unsafe DOM or code sink.
// Usage: node verify/client-files.mjs <file> [...]
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { assert } from './lib.mjs';

const SINK = /insertAdjacentHTML|document\.write|outerHTML\s*=|\beval\(|new Function\(|\.innerHTML\s*\+?=\s*(?!\s*(''|""|``)\s*[;,)])/;
assert.ok(SINK.test('el.innerHTML = name') && SINK.test('x.insertAdjacentHTML("a", b)') && !SINK.test("el.innerHTML = '';"), 'sink matcher self-test');
const files = process.argv.slice(2);
assert.ok(files.length > 0, 'no files given');
for (const f of files) {
  assert.ok(fs.existsSync(f), 'missing ' + f);
  if (f.endsWith('.js')) {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
    const src = fs.readFileSync(f, 'utf8');
    assert.ok(!SINK.test(src), f + ': unsafe DOM or code sink');
    // a feature module installs itself; a core file (client/loading.js, client/theme-boot.js) only parses and stays sink-free
    if (/[\\/]features[\\/]/.test(f)) assert.match(src, /export function install\s*\(/, f + ': must export install(app)');
  }
}
console.log(`client files clean (${files.length})`);
