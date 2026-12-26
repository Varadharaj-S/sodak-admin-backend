// Requirement 4: production HTTPS and secure proxy behaviour, with the REAL deploy/nginx.conf in front of the real API.
// Only the upstream address, certificate paths and ports are substituted. Needs nginx and openssl (skipped without them).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import https from 'node:https';
import { after, before, describe, it } from 'node:test';
import { liveChecks } from '../scripts/check-deploy-security.mjs';

const HAVE = spawnSync('nginx', ['-v']).status === 0 && spawnSync('openssl', ['version']).status === 0;
const API = 3181, HTTP = 18081, HTTPS = 18443;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngx-'));
let api, nginxStarted = false;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const nginx = (...a) => spawnSync('nginx', ['-p', dir, '-c', path.join(dir, 'nginx.conf'), '-e', path.join(dir, 'error.log'), '-g', `pid ${dir}/nginx.pid;`, ...a], { encoding: 'utf8' });

before(async () => {
  if (!HAVE) return;
  spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', `${dir}/k.pem`, '-out', `${dir}/c.pem`, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  fs.mkdirSync(`${dir}/logs`);
  const conf = fs.readFileSync('deploy/nginx.conf', 'utf8').replace('server api:3000', `server 127.0.0.1:${API}`).replace('/etc/nginx/certs/fullchain.pem', `${dir}/c.pem`).replace('/etc/nginx/certs/privkey.pem', `${dir}/k.pem`)
    .replace('listen 8080 default_server', `listen ${HTTP} default_server`).replace('listen 8443 ssl http2 default_server', `listen ${HTTPS} ssl http2 default_server`);
  fs.writeFileSync(`${dir}/nginx.conf`, conf);
  api = spawn('node', ['src/server.js'], { env: { ...process.env, NODE_ENV: 'test', ROLE: 'api', PORT: String(API), PGLITE_DIR: 'memory://', DATABASE_URL: '', LOG_LEVEL: 'silent', FORCE_HTTPS: 'true', TRUST_PROXY: '1', PUBLIC_ORIGIN: `https://localhost:${HTTPS}`, JUDGE0_URL: 'http://127.0.0.1:1', IP_LIMIT_PER_MIN: '6', REDIS_URL: '', METRICS_TOKEN: 'm' }, stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`http://127.0.0.1:${API}/api/v1/health/live`)).status === 200) break; } catch { /* starting */ } await wait(250); }
  const t = nginx('-t'); assert.equal(t.status, 0, t.stderr);
  assert.equal(nginx().status, 0); nginxStarted = true; await wait(500);
});
after(() => { api?.kill('SIGKILL'); if (nginxStarted) nginx('-s', 'quit'); fs.rmSync(dir, { recursive: true, force: true }); });

// a client that accepts our self-signed test certificate and lets us send ANY headers, including forged ones
const req = (opts, body) => new Promise((resolve, reject) => { const r = https.request({ host: '127.0.0.1', port: HTTPS, rejectUnauthorized: false, ...opts }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d })); }); r.on('error', reject); if (body) r.write(body); r.end(); });

describe('HTTPS and secure proxy behaviour (real nginx.conf, real API)', { skip: !HAVE }, () => {
  it('the shipped nginx.conf is valid nginx configuration', () => { assert.equal(nginx('-t').status, 0); });

  it('every live deployment check passes (headers, redirect, TLS versions, hidden metrics)', async () => {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    const res = await liveChecks({ base: `https://127.0.0.1:${HTTPS}`, httpBase: `http://127.0.0.1:${HTTP}` });
    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    assert.deepEqual(res.filter((r) => r.status !== 'PASS'), [], JSON.stringify(res.filter((r) => r.status !== 'PASS')));
    assert.ok(res.length >= 10);
  });

  it('a client cannot fake the client address: a forged X-Forwarded-For does not dodge the per-address rate limit', async () => {
    await wait(1100);
    const codes = [];
    for (let i = 0; i < 12; i++) codes.push((await req({ path: '/api/v1/tags', headers: { 'x-forwarded-for': `203.0.113.${i + 1}` } })).status);
    assert.ok(codes.filter((c) => c === 429).length >= 5, `the API must have seen ONE address (nginx's view) and limited it: ${codes}`);
  });

  it('a client cannot fake HTTPS: X-Forwarded-Proto: https over the plain port is still redirected and never served', async () => {
    const r = await fetch(`http://127.0.0.1:${HTTP}/api/v1/tags`, { redirect: 'manual', headers: { 'x-forwarded-proto': 'https' } });
    assert.equal(r.status, 308); assert.ok(r.headers.get('location').startsWith('https://'));
  });

  it('plain-HTTP credentials are never forwarded to the API', async () => {
    const r = await fetch(`http://127.0.0.1:${HTTP}/api/v1/auth/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@b.co', password: 'password123' }) });
    assert.equal(r.status, 308);
  });

  it('reaching the API port directly over plain HTTP is refused by the application itself (defence in depth)', async () => {
    const r = await fetch(`http://127.0.0.1:${API}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 403); assert.equal((await r.json()).error.code, 'HTTPS_REQUIRED');
    const live = await fetch(`http://127.0.0.1:${API}/api/v1/health/live`); assert.equal(live.status, 200, 'container health probes still work over plain HTTP');
  });

  it('oversized bodies are cut off at the edge (413) and never reach the API', async () => {
    const r = await req({ method: 'POST', path: '/api/v1/auth/login', headers: { 'content-type': 'application/json' } }, `{"email":"${'a'.repeat(300_000)}"}`);
    assert.equal(r.status, 413);
  });

  it('the application sets HSTS only once even though both layers could (nginx owns it)', async () => {
    await wait(1100);
    const r = await req({ path: '/api/v1/tags' });
    assert.equal(String(r.headers['strict-transport-security']).split(',').length, 1);
  });
});

describe('the TLS check can actually fail', { skip: !HAVE }, () => {
  it('flags a server that still accepts TLS 1.0/1.1 (so a pass above is meaningful)', async () => {
    // a deliberately weak nginx: same config but with old protocols allowed and a lowered OpenSSL security level for ciphers
    const weakDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngxweak-')); fs.mkdirSync(`${weakDir}/logs`);
    const conf = fs.readFileSync(`${dir}/nginx.conf`, 'utf8').replace('TLSv1.2 TLSv1.3', 'TLSv1 TLSv1.1 TLSv1.2 TLSv1.3').replace(/ssl_ciphers [^;]+;/, 'ssl_ciphers ALL:@SECLEVEL=0;').replace(`listen ${HTTP}`, 'listen 18082').replace(`listen ${HTTPS}`, 'listen 18444');
    fs.writeFileSync(`${weakDir}/nginx.conf`, conf);
    const run = (...a) => spawnSync('nginx', ['-p', weakDir, '-c', `${weakDir}/nginx.conf`, '-e', `${weakDir}/e.log`, '-g', `pid ${weakDir}/n.pid;`, ...a], { encoding: 'utf8' });
    try {
      assert.equal(run().status, 0); await wait(400);
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
      const res = await liveChecks({ base: 'https://127.0.0.1:18444' });
      delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      const weak = res.filter((r) => r.id.startsWith('L09') && r.status === 'FAIL');
      // OpenSSL 3 on this machine may itself refuse to speak TLS 1.0/1.1 even at SECLEVEL=0; if so the probe cannot prove acceptance
      const probe = spawnSync('openssl', ['s_client', '-connect', '127.0.0.1:18444', '-tls1_1', '-cipher', 'ALL:@SECLEVEL=0'], { input: '', encoding: 'utf8' });
      if (/Server certificate/.test(probe.stdout)) assert.equal(weak.length, 2, 'both legacy protocols must be reported as accepted');
      else console.log('      (this OpenSSL cannot negotiate TLS 1.0/1.1 at all: acceptance cannot be demonstrated here)');
    } finally { run('-s', 'quit'); fs.rmSync(weakDir, { recursive: true, force: true }); }
  });
});
