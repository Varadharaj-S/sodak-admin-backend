// npm run setup : creates secrets, starts Judge0 with Docker, waits until it is ready.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import dotenv from 'dotenv';

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { stdio: 'inherit', ...opts });
const quiet = (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;

console.log('Setting up Judge0 CE (the open source code execution engine)\n');

if (!quiet('docker', ['compose', 'version'])) {
  console.error('Docker with the "docker compose" plugin is required and was not found.\n  Install it from https://docs.docker.com/get-docker/ and run this again.\n' +
    '  Already have Judge0 running elsewhere (VPS, another machine)? Skip this and put its address in .env:\n  JUDGE0_URL=http://<host>:2358   JUDGE0_AUTH_TOKEN=<token>');
  process.exit(1);
}
if (process.platform === 'win32') {
  console.warn('WARNING: Judge0 does not support Windows directly. Run this inside WSL2 (Linux), or on a Linux machine/VPS and set JUDGE0_URL.\n');
}
if (process.platform === 'linux' && fs.existsSync('/sys/fs/cgroup/cgroup.controllers')) {
  console.warn('WARNING: this machine uses cgroup v2, but Judge0 v1.13.1 needs cgroup v1 for its sandbox.\n' +
    '  Fix: add systemd.unified_cgroup_hierarchy=0 to GRUB_CMDLINE_LINUX in /etc/default/grub, run `sudo update-grub`, reboot.\n' +
    '  Continuing anyway. If submissions fail with sandbox/isolate errors, this is the reason.\n');
}

if (run('node', ['scripts/init-secrets.js']).status !== 0) process.exit(1);
dotenv.config({ override: true });

console.log('\nStarting containers (the first run downloads images, this can take a few minutes)...');
if (run('docker', ['compose', 'up', '-d', 'judge0-server', 'judge0-workers']).status !== 0) process.exit(1);

const url = (process.env.JUDGE0_URL || 'http://localhost:2358').replace(/\/$/, '');
const headers = process.env.JUDGE0_AUTH_TOKEN ? { 'X-Auth-Token': process.env.JUDGE0_AUTH_TOKEN } : {};
process.stdout.write(`\nWaiting for Judge0 at ${url} `);
const deadline = Date.now() + 240_000;
for (;;) {
  try {
    const res = await fetch(`${url}/languages`, { headers, signal: AbortSignal.timeout(3000) });
    if (res.ok) { console.log(`\n\nJudge0 is ready (${(await res.json()).length} languages).\nNow run: npm start`); process.exit(0); }
  } catch { /* not up yet */ }
  if (Date.now() > deadline) break;
  process.stdout.write('.');
  await new Promise((r) => setTimeout(r, 3000));
}
console.error('\n\nJudge0 did not become ready in 4 minutes. Check the logs: npm run judge0:logs');
process.exit(1);
