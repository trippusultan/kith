# Kith on Oracle Cloud Always Free

A VM in Mumbai or Hyderabad that runs all day, every day, at no cost. What you do in the browser, and what the scripts do after it.

## 1. Sign up (you)

1. Go to cloud.oracle.com and pick **Sign up**. Oracle asks for a card to check you are a person. It does not charge an Always Free account.
2. For the **home region**, choose **India West (Mumbai)** or **India South (Hyderabad)**. You can't change this later, and Always Free VMs only run in the home region.

## 2. Create the VM (you)

Go to **Compute → Instances → Create instance** and set:

- **Image:** Canonical Ubuntu 24.04.
- **Shape:** `VM.Standard.A1.Flex` (Ampere) with 2 OCPU and 12 GB. That's half the free allowance; up to 4 OCPU / 24 GB stays free. If Oracle says it is "out of capacity", try again later or pick `VM.Standard.E2.1.Micro` (AMD, 1 GB), which also runs Kith.
- **Networking:** keep "Assign a public IPv4 address" on.
- **SSH keys:** paste your public key, which is the contents of `.ssh\id_ed25519.pub` in your Windows user folder.

When it is running, copy its **Public IP**.

## 3. Open the web ports (you)

Go to **Instance → Subnet → Security list → Add ingress rules** and add two rules, both with source `0.0.0.0/0` and protocol TCP: destination port **80**, and destination port **443**. (The installer opens the same ports in the VM's own firewall.)

## 4. Install and move the data (scripts)

```
node deploy/oracle/ship.mjs --host ubuntu@<public ip> --migrate-from <instabox box>
node deploy/web.mjs --api https://<public-ip-with-dashes>.sslip.io
cd dist/web && firebase deploy --only hosting --project <firebase project>
```

What `ship.mjs` does:

- Installs Node 24 (checked against its checksum), Caddy, and a `kith` systemd service.
- Caddy gets a free HTTPS certificate for `<ip>.sslip.io`, a name that already points at your IP. Pass `--domain` to use your own name instead, such as a free DuckDNS one.
- The database and uploads live in `/var/lib/kith`. A redeploy (the same command without `--migrate-from`) replaces only the code.
- `--migrate-from` stops the instabox server, copies its database and uploads across once, and leaves that server stopped, so nothing is written to the old copy afterwards.

## Keeping it free and up

- **Idle VMs can be reclaimed.** Oracle may take back an Always Free VM that stays idle for 7 days: CPU under 20% (95th percentile), network under 20%, and on A1 also memory under 20%. A chat server with a few users can look idle.
- **To avoid that,** upgrade the account to **Pay As You Go**. Always Free resources still cost nothing there, and idle reclaim no longer applies. Set a budget alert of ₹1 so any charge shows up at once.
