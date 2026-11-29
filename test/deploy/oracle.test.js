// The Oracle deploy kit, read as text: what it installs, where the data lives, what it opens, and how it migrates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const install = fs.readFileSync(new URL('../../deploy/oracle/install.sh', import.meta.url), 'utf8');
const ship = fs.readFileSync(new URL('../../deploy/oracle/ship.mjs', import.meta.url), 'utf8');
const block = (tag) => install.match(new RegExp(String.raw`<<${tag}\n([\s\S]*?)\n${tag}\n`))?.[1] ?? '';
const unit = block('UNIT');
const caddy = block('CADDY');

test('install.sh is valid bash with LF endings', { skip: spawnSync('bash', ['-c', 'true']).status !== 0 && 'no bash' }, () => {
  assert.ok(!install.includes('\r'), 'CRLF would break bash on the VM');
  const r = spawnSync('bash', ['-n', 'deploy/oracle/install.sh'], { cwd: new URL('../..', import.meta.url) });
  assert.equal(r.status, 0, String(r.stderr));
});

test('the unit runs the unchanged server from the code dir, with its data on its own path', () => {
  assert.match(unit, /^ExecStart=\/opt\/node\/bin\/node server\/index\.js$/m);
  assert.match(unit, /^WorkingDirectory=\/opt\/kith\/app$/m);
  assert.match(unit, /DB_FILE=\/var\/lib\/kith\/parley\.db/);
  assert.match(unit, /DATA_DIR=\/var\/lib\/kith\/data/);
  assert.match(unit, /^User=kith$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^ReadWritePaths=\/var\/lib\/kith$/m);
  // a redeploy replaces /opt/kith/app whole, so nothing it removes may hold data
  assert.match(install, /rm -rf \/opt\/kith\/app && mv \/opt\/kith\/app\.new \/opt\/kith\/app/);
  assert.ok(!/rm -rf \/var\/lib\/kith/.test(install), 'install never deletes the data');
});

test('the server config trusts the local proxy and lets the site call it', () => {
  const origins = install.match(/^ORIGINS='(.*)'$/m)?.[1];
  const raw = unit.match(/^Environment='PARLEY_CONFIG=(.*)'$/m)?.[1];
  assert.ok(origins && raw);
  const config = JSON.parse(raw.replace('$ORIGINS', origins));
  assert.equal(config.trustProxy, true);
  assert.deepEqual(config.corsOrigins, ['https://kith.web.app', 'https://kith.firebaseapp.com']);
});

test('Caddy serves the domain over HTTPS and proxies to the server', () => {
  assert.match(caddy, /^\$DOMAIN \{$/m);
  assert.match(caddy, /reverse_proxy 127\.0\.0\.1:3000/);
  assert.ok(!/http:\/\/|tls internal|auto_https off/.test(caddy), 'no plain-http or self-signed site');
});

test('ports 80 and 443 are opened in the VM firewall and kept across reboots', () => {
  assert.match(install, /for PORT in 80 443; do/);
  assert.match(install, /iptables -I INPUT 1 -p tcp --dport "\$PORT" -m state --state NEW -j ACCEPT/);
  assert.match(install, /netfilter-persistent save/);
});

test('Node 24 is checked against its published checksum', () => {
  assert.match(install, /latest-v24\.x/);
  assert.match(install, /sha256sum -c -/);
});

test('migration stops the old server before copying, and copies only once', () => {
  const stop = ship.indexOf("'sudo systemctl stop parley && tar -czf /tmp/kith-data.tgz -C /data/home/parley-db .'");
  assert.ok(stop > 0, 'the box server stops in the same command that archives its data');
  assert.ok(ship.indexOf('/var/lib/kith/.migrated || {') < stop, 'the once-only guard runs before the box is touched');
  const restore = ship.indexOf("'sudo systemctl stop kith'");
  assert.ok(restore > stop && ship.indexOf("'sudo systemctl start kith'") > restore, 'the new server is stopped while its data is replaced');
  assert.ok(ship.indexOf("'sudo touch /var/lib/kith/.migrated'") > restore);
});

test('ship.mjs refuses unsafe arguments before running anything', () => {
  for (const args of [[], ['--host', 'ubuntu@1.2.3.4;rm -rf /'], ['--host', 'ubuntu@1.2.3.4', '--domain', 'x;y'], ['--host', 'ubuntu@1.2.3.4', '--migrate-from', 'a b']]) {
    const r = spawnSync(process.execPath, ['deploy/oracle/ship.mjs', ...args], { cwd: new URL('../..', import.meta.url), encoding: 'utf8' });
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.ok(!r.stdout.includes('>'), 'nothing ran');
  }
});
