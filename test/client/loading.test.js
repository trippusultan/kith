import test from 'node:test';
import assert from 'node:assert/strict';
import { ruled, draft, SHAPES } from '../../client/loading.js';

// a stand-in for dom.js h(): plain objects, null and false children dropped, arrays flattened
const h = (tag, attrs = {}, ...kids) => ({ tag, attrs, kids: kids.flat(Infinity).filter((k) => k != null && k !== false) });
const all = (n, pred, out = []) => { if (n && typeof n === 'object') { if (pred(n)) out.push(n); (n.kids || []).forEach((k) => all(k, pred, out)); } return out; };
const cls = (c) => (n) => (' ' + (n.attrs?.class || '') + ' ').includes(' ' + c + ' ');

test('every kind draws its hand-set shape, inked one line after another', () => {
  for (const kind of Object.keys(SHAPES)) {
    const tree = ruled(h, kind, 'Loading ' + kind);
    const lines = all(tree, cls('ruled-line'));
    const want = SHAPES[kind].reduce((n, row) => n + row.length, 0); // a name or a dot takes a slot too, only names are lines
    const names = SHAPES[kind].filter((row) => typeof row[0] === 'object' && row[0].name).length;
    const dots = SHAPES[kind].filter((row) => typeof row[0] === 'object' && row[0].dot).length;
    assert.equal(lines.length, want - dots, kind + ': one line per width' + (names ? ', the name included' : ''));
    const order = lines.map((l) => Number(/--i:(\d+)/.exec(l.attrs.style)[1]));
    assert.deepEqual(order, [...order].sort((a, b) => a - b), kind + ': the stagger runs top to bottom');
    assert.equal(new Set(order).size, order.length, kind + ': no two lines ink at once');
  }
  assert.equal(all(ruled(h, 'messages', 'x'), cls('ruled-face')).length, SHAPES.messages.length, 'a face per message group');
  assert.deepEqual(ruled(h, 'nonsense', 'x').attrs.class, 'ruled ruled-nonsense');
  assert.equal(all(ruled(h, 'nonsense', 'x'), cls('ruled-row')).length, SHAPES.rows.length, 'an unknown kind falls back to plain rows');
});

test('the rows are decoration; the status speaks only when given words', () => {
  const tree = ruled(h, 'rows', 'Loading bans');
  const sheet = all(tree, cls('ruled-sheet'))[0];
  assert.equal(sheet.attrs['aria-hidden'], 'true');
  const status = all(tree, (n) => n.attrs?.role === 'status');
  assert.equal(status.length, 1);
  assert.deepEqual(status[0].kids, ['Loading bans']);
  assert.equal(all(ruled(h, 'channels', ''), (n) => n.attrs?.role === 'status').length, 0, 'no empty status');
});

test('the drawn mark without its original still gives a captioned status', () => {
  const tree = draft(h, 'connecting', { cls: 'is-stopped' });
  assert.equal(tree.attrs.class, 'boot is-stopped');
  const cap = all(tree, cls('boot-caption'))[0];
  assert.equal(cap.attrs.role, 'status');
  assert.deepEqual(cap.kids, ['connecting']);
});
