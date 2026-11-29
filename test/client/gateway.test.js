import test from 'node:test';
import assert from 'node:assert/strict';
import { connectGateway } from '../../client/gateway.js';

class FakeES {
  constructor(url) { this.url = url; this.closed = false; this.readyState = 0; FakeES.last = this; }
  close() { this.closed = true; this.readyState = 2; }
  emit(data) { this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) }); }
}

test('opens the stream with an encoded token and routes frames', () => {
  const seen = [];
  let hello = null;
  const gw = connectGateway({ baseUrl: 'http://h', token: 'a b/c', EventSource: FakeES, onHello: (d) => { hello = d; }, onDispatch: (t, d) => seen.push([t, d]) });
  assert.equal(FakeES.last.url, 'http://h/gateway?token=' + encodeURIComponent('a b/c'));
  FakeES.last.emit({ op: 10, d: { heartbeat_interval: 25000 }, s: 1 });
  FakeES.last.emit({ op: 0, t: 'READY', d: { n: 1 }, s: 2 });
  FakeES.last.emit({ op: 7, d: {}, s: 3 });
  assert.deepEqual(hello, { heartbeat_interval: 25000 });
  assert.deepEqual(seen, [['READY', { n: 1 }]]);
  gw.close();
  assert.equal(FakeES.last.closed, true);
});

test('ignores malformed frames', () => {
  const seen = [];
  connectGateway({ token: 't', EventSource: FakeES, onDispatch: (t) => seen.push(t) });
  FakeES.last.emit('not json');
  FakeES.last.emit('null');
  FakeES.last.emit({ op: 0, t: 'X', d: {} });
  assert.deepEqual(seen, ['X']);
});

test('onError reports readyState and goes quiet after close', () => {
  const errs = [];
  const gw = connectGateway({ token: 't', EventSource: FakeES, onError: (_e, rs) => errs.push(rs) });
  const es = FakeES.last;
  es.onerror({});
  es.readyState = 2;
  es.onerror({});
  assert.deepEqual(errs, [0, 2]);
  gw.close();
  assert.equal(es.onerror, null);
  assert.equal(es.onmessage, null);
});
