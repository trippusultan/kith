// Puts the Kith server on an Oracle Cloud VM, over ssh, from this checkout (working tree, not a commit).
//   node deploy/oracle/ship.mjs --host ubuntu@<public ip> [--domain <name>] [--key ~/.ssh/id_ed25519] [--migrate-from <instabox box>]
// --domain defaults to <ip with dashes>.sslip.io, a free name that points at the IP, so Caddy can get a certificate.
// --migrate-from copies the database and uploads from the instabox box once: it stops the box's server first
// (so nothing written there afterwards is lost), and leaves it stopped. A VM already migrated refuses a second copy.
// Then point the site at the VM: node deploy/web.mjs --api https://<domain>, and deploy dist/web.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (name) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : undefined; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const host = arg('host');
if (!host || !/^[A-Za-z0-9._-]+@[A-Za-z0-9.:-]+$/.test(host)) { console.error('--host user@address is required'); process.exit(2); }
const addr = host.split('@')[1];
const domain = arg('domain') ?? (/^\d+\.\d+\.\d+\.\d+$/.test(addr) ? addr.replaceAll('.', '-') + '.sslip.io' : addr);
if (!/^[A-Za-z0-9.-]+$/.test(domain)) { console.error('bad --domain'); process.exit(2); }
const box = arg('migrate-from');
if (box !== undefined && !/^[A-Za-z0-9_-]+$/.test(box)) { console.error('bad --migrate-from'); process.exit(2); }
const sshOpts = ['-o', 'StrictHostKeyChecking=accept-new', ...(arg('key') ? ['-i', arg('key')] : [])];

function run(cmd, args, opts = {}) {
  console.log('>', cmd === process.execPath ? 'instabox' : cmd, args.filter((a) => !a.endsWith('instabox.mjs')).join(' '));
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.status !== 0) { console.error(`failed (${r.error?.message ?? 'exit ' + r.status})`); process.exit(1); }
  return r;
}
const ssh = (script) => run('ssh', [...sshOpts, host, script]);
const scp = (file, to) => run('scp', [...sshOpts, file, `${host}:${to}`]);
// instabox's npm shim is a shell script on Windows; run its module with this node instead
const ib = process.platform === 'win32'
  ? (args) => run(process.execPath, [path.join(process.env.APPDATA, 'npm', 'node_modules', 'instabox', 'bin', 'instabox.mjs'), ...args])
  : (args) => run('instabox', args);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-ship-'));
try {
  // tar writes to stdout: Git Bash's tar reads "C:\..." in -f as a remote host
  const code = spawnSync('tar', ['-czf', '-', 'package.json', 'server', 'client', 'deploy'], { cwd: root, maxBuffer: 1 << 28 });
  if (code.status !== 0) { console.error(String(code.stderr)); process.exit(1); }
  fs.writeFileSync(path.join(tmp, 'kith.tgz'), code.stdout);
  scp(path.join(tmp, 'kith.tgz'), '/tmp/kith.tgz');
  ssh(`set -e; rm -rf ~/kith-src; mkdir ~/kith-src; tar -xzf /tmp/kith.tgz -C ~/kith-src; sudo bash ~/kith-src/deploy/oracle/install.sh ${domain}`);

  if (box) {
    ssh('test ! -e /var/lib/kith/.migrated || { echo "this VM already holds migrated data; not copying again" >&2; exit 1; }');
    // stopping the server checkpoints the WAL into parley.db; the archive still carries any -wal left behind
    ib(['exec', box, '--', 'sudo systemctl stop parley && tar -czf /tmp/kith-data.tgz -C /data/home/parley-db .']);
    ib(['pull', box, '/tmp/kith-data.tgz', path.join(tmp, 'kith-data.tgz')]);
    ib(['exec', box, '--', 'rm -f /tmp/kith-data.tgz']);
    scp(path.join(tmp, 'kith-data.tgz'), '/tmp/kith-data.tgz');
    ssh([
      'set -e', 'sudo systemctl stop kith',
      'sudo find /var/lib/kith -mindepth 1 -delete',
      'sudo tar -xzf /tmp/kith-data.tgz -C /var/lib/kith',
      'sudo touch /var/lib/kith/.migrated', 'sudo chown -R kith:kith /var/lib/kith',
      'sudo systemctl start kith', 'rm -f /tmp/kith-data.tgz',
      'for i in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:3000/features.json && exit 0; sleep 1; done; exit 1',
    ].join('; '));
    console.log(`data moved from ${box}; its server is stopped (restart it with: instabox exec ${box} -- sudo systemctl start parley)`);
  }
  console.log(`\nKith runs at https://${domain}\nnext: node deploy/web.mjs --api https://${domain} && (cd dist/web && firebase deploy --only hosting --project <firebase project>)`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
