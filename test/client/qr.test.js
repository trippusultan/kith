import { test } from 'node:test';
import assert from 'node:assert/strict';
import { qr, qrPath, rsDivisor, rsRemainder, formatBits, versionBits, dataCodewords, interleave } from '../../client/qr.js';

test('Reed-Solomon matches the standard HELLO WORLD 1-M example', () => {
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(rsRemainder(data, rsDivisor(10)), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

test('format and version words match the published tables', () => {
  const m = ['101010000010010', '101000100100101', '101111001111100', '101101101001011',
    '100010111111001', '100000011001110', '100111110010111', '100101010100000'];
  m.forEach((bits, mask) => assert.equal(formatBits(mask).toString(2).padStart(15, '0'), bits, 'mask ' + mask));
  assert.equal(versionBits(7).toString(2).padStart(18, '0'), '000111110010010100');
  assert.equal(versionBits(8).toString(2).padStart(18, '0'), '001000010110111100');
  assert.equal(versionBits(10).toString(2).padStart(18, '0'), '001010010011010011');
});

test('block tables add up to the modules each version has for data', () => {
  for (let ver = 1; ver <= 10; ver++) {
    let raw = (16 * ver + 128) * ver + 64;
    if (ver >= 2) { const n = Math.floor(ver / 7) + 2; raw -= (25 * n - 10) * n - 55; if (ver >= 7) raw -= 36; }
    const bytes = Array(dataCodewords([], ver).length).fill(0);
    assert.equal(interleave(bytes, ver).length, Math.floor(raw / 8), 'version ' + ver);
  }
});

// read the grid back the way a scanner would: format word, unmask, zigzag, de-interleave is not needed to compare codewords
function readBack({ size, modules, version }) {
  const m = modules.map((r) => r.slice());
  let f = 0; for (let i = 0; i < 6; i++) f |= m[i][8] << i; // (8, i) for bits 0-5
  f |= m[7][8] << 6; f |= m[8][8] << 7; f |= m[8][7] << 8; for (let i = 9; i < 15; i++) f |= m[8][14 - i] << i;
  const mask = [0, 1, 2, 3, 4, 5, 6, 7].find((k) => formatBits(k) === f);
  assert.notEqual(mask, undefined, 'format word decodes to a mask');
  // rebuild the function-pattern map independently of the encoder by encoding a same-version blank and diffing the two masks is circular,
  // so derive it from the layout rules instead
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const mark = (x, y) => { if (x >= 0 && y >= 0 && x < size && y < size) fn[y][x] = true; };
  for (const [ox, oy] of [[0, 0], [size - 8, 0], [0, size - 8]]) for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) mark(ox + x, oy + y);
  for (let i = 0; i < size; i++) { mark(i, 6); mark(6, i); }
  for (let i = 0; i < 9; i++) { mark(8, i); mark(i, 8); }
  for (let i = 0; i < 8; i++) { mark(size - 1 - i, 8); mark(8, size - 1 - i); }
  if (version >= 7) for (let i = 0; i < 18; i++) { mark(size - 11 + (i % 3), Math.floor(i / 3)); mark(Math.floor(i / 3), size - 11 + (i % 3)); }
  if (version >= 2) {
    const n = Math.floor(version / 7) + 2, step = Math.ceil((version * 4 + 4) / (n * 2 - 2)) * 2, al = [6];
    for (let p = size - 7; al.length < n; p -= step) al.splice(1, 0, p);
    for (const ay of al) for (const ax of al) {
      // only the three positions that sit on a finder are left out
      const last = size - 7;
      if ((ax === 6 && ay === 6) || (ax === 6 && ay === last) || (ax === last && ay === 6)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) mark(ax + dx, ay + dy);
    }
  }
  const masks = [(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0];
  const bits = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let v = 0; v < size; v++) for (let j = 0; j < 2; j++) {
      const x = right - j, y = ((right + 1) & 2) === 0 ? size - 1 - v : v;
      if (!fn[y][x]) bits.push(m[y][x] ^ (masks[mask](x, y) ? 1 : 0));
    }
  }
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  return { mask, codewords: out };
}

test('an otpauth link encodes, and its codewords read back out of the grid', () => {
  const url = 'otpauth://totp/Parley:mira_okafor_the_longest_name_ok?secret=AW6ZCZXXS5ERSBCZ6TZT3YHXDQIZOW2V&issuer=Parley';
  const code = qr(url);
  assert.equal(code.size, code.version * 4 + 17);
  assert.ok(code.version >= 6 && code.version <= 8, 'version ' + code.version);
  const bytes = [...new TextEncoder().encode(url)];
  const want = interleave(dataCodewords(bytes, code.version), code.version);
  const got = readBack(code);
  assert.equal(got.mask, code.mask);
  assert.deepEqual(got.codewords.slice(0, want.length), want);
  // finder corners are dark, separators light, timing alternates, dark module set
  for (const [x, y] of [[0, 0], [code.size - 1, 0], [0, code.size - 1]]) assert.equal(code.modules[y][x], 1);
  assert.equal(code.modules[7][7], 0);
  for (let i = 8; i < code.size - 8; i++) assert.equal(code.modules[6][i], i % 2 === 0 ? 1 : 0);
  assert.equal(code.modules[code.size - 8][8], 1);
});

test('short text picks version 1, too much text is refused, path covers every dark module', () => {
  const c = qr('Parley');
  assert.equal(c.version, 1);
  const dark = c.modules.flat().reduce((a, b) => a + b, 0);
  const area = [...qrPath(c).matchAll(/h(\d+)/g)].reduce((a, [, w]) => a + Number(w), 0);
  assert.equal(area, dark);
  assert.throws(() => qr('x'.repeat(300)), /Too long/);
});
