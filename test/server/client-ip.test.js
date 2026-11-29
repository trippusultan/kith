import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientIp } from '../../server/rest.js';

const req = (sock, xff) => ({ socket: { remoteAddress: sock }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } });

test('without trustProxy the socket address is used, whatever the headers say', () => {
  assert.equal(clientIp(req('::ffff:127.0.0.1', '203.0.113.9')), '::ffff:127.0.0.1');
  assert.equal(clientIp(req('198.51.100.4', '203.0.113.9'), false), '198.51.100.4');
});

test('with trustProxy a loopback connection takes the last forwarded address', () => {
  assert.equal(clientIp(req('::ffff:127.0.0.1', '203.0.113.9'), true), '203.0.113.9');
  assert.equal(clientIp(req('127.0.0.1', '10.0.0.1, 203.0.113.9'), true), '203.0.113.9');
  assert.equal(clientIp(req('::1', ' 2001:db8::7 '), true), '2001:db8::7');
});

test('with trustProxy a direct connection cannot claim another address', () => {
  assert.equal(clientIp(req('198.51.100.4', '203.0.113.9'), true), '198.51.100.4');
  assert.equal(clientIp(req('::ffff:198.51.100.4', '127.0.0.1'), true), '::ffff:198.51.100.4');
});

test('a missing or junk header falls back to the socket', () => {
  assert.equal(clientIp(req('127.0.0.1'), true), '127.0.0.1');
  assert.equal(clientIp(req('127.0.0.1', 'not-an-ip'), true), '127.0.0.1');
  assert.equal(clientIp(req('127.0.0.1', '203.0.113.9, '), true), '127.0.0.1');
});
