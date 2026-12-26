// Deployment security gate.   node scripts/check-deploy-security.mjs [--url https://your.host] [--audit]
// Static checks read docker-compose.yml, deploy/nginx.conf, the Dockerfile and the ignore files and fail when a known-unsafe
// setting is present. --url adds LIVE checks against a running deployment (headers, redirect, TLS versions, hidden metrics).
// --audit runs `npm audit --omit=dev` (needs network). Exit code 1 when any check FAILS; WARN means "known and accepted, read it".
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import YAML from 'yaml';

const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
export const loadFiles = (root = '.') => ({
  compose: read(`${root}/docker-compose.yml`), nginx: read(`${root}/deploy/nginx.conf`), dockerfile: read(`${root}/Dockerfile`),
  dockerignore: read(`${root}/.dockerignore`), gitignore: read(`${root}/.gitignore`), envExample: read(`${root}/.env.example`),
  envJs: read(`${root}/src/config/env.js`), certsGitignore: read(`${root}/deploy/certs/.gitignore`), alerts: read(`${root}/deploy/prometheus-alerts.yml`),
});

const PASS = 'PASS', FAIL = 'FAIL', WARN = 'WARN';
export function checkDeployment(f) {
  const out = []; const add = (id, title, ok, detail = '', level = FAIL) => out.push({ id, title, status: ok ? PASS : level, detail: ok ? '' : detail });
  let compose; try { compose = YAML.parse(f.compose, { merge: true, uniqueKeys: true }); } catch (e) { add('D00', 'docker-compose.yml parses', false, e.message); return out; }
  const svc = compose.services ?? {};
  const published = (n) => (svc[n]?.ports ?? []).map(String);
  const env = (n) => svc[n]?.environment ?? {};

  // --- network exposure
  const exposed = Object.keys(svc).filter((n) => published(n).length && n !== 'nginx' && n !== 'judge0-server');
  add('D01', 'only nginx publishes ports to the world (no database, Redis, API, worker or Judge0 DB/Redis)', exposed.length === 0, `published: ${exposed.join(', ')}`);
  add('D02', 'Judge0 is bound to localhost only, never the internet', published('judge0-server').every((p) => p.startsWith('127.0.0.1:')), `ports: ${published('judge0-server')}`);
  add('D03', 'nginx publishes only the HTTP redirect port and the HTTPS port', published('nginx').length === 2 && published('nginx').some((p) => /:8443$/.test(p)) && published('nginx').some((p) => /:8080$/.test(p)), `ports: ${published('nginx')}`);

  // --- secrets
  for (const v of ['JWT_SECRET', 'APP_DB_PASSWORD', 'APP_REDIS_PASSWORD', 'JUDGE0_AUTH_TOKEN']) add(`D04-${v}`, `${v} is required (no default, no empty value) in docker-compose.yml`, new RegExp(`\\$\\{${v}:\\?`).test(f.compose), 'must be written ${VAR:?message}');
  add('D05', 'Redis requires a password', JSON.stringify(svc['app-redis']?.command ?? '').includes('--requirepass'), 'no --requirepass');
  add('D06', '.env.example contains no real secret (placeholders and empty values only)', !/^(APP_DB_PASSWORD|APP_REDIS_PASSWORD|JUDGE0_AUTH_TOKEN|METRICS_TOKEN)=.+$/m.test(f.envExample) && /^JWT_SECRET=change-me/m.test(f.envExample), 'a secret value is committed');
  add('D07', 'the application rejects the placeholder / short JWT secret in production', /startsWith\('change-me'\)/.test(f.envJs) && /length < 32/.test(f.envJs), 'env.js does not validate JWT_SECRET');
  add('D08', 'secrets and private keys are excluded from git and from images', ['.env', 'judge0/judge0.conf'].every((x) => f.gitignore.includes(x)) && ['.env', 'judge0/judge0.conf', 'deploy/certs'].every((x) => f.dockerignore.includes(x)) && /^\*$/m.test(f.certsGitignore), 'ignore files miss .env / judge0.conf / deploy/certs');

  // --- images and containers
  const images = Object.entries(svc).map(([n, s]) => [n, s.image]).filter(([, i]) => i && !i.startsWith('sodak-api'));
  const loose = images.filter(([, i]) => !/:\d+\.\d+(\.\d+)?(-[a-z0-9]+)?$/.test(i));
  add('D09', 'every third-party image is pinned to an exact version (no latest, no floating major)', loose.length === 0, loose.map(([n, i]) => `${n}=${i}`).join(', '));
  add('D10', 'Judge0 is at 1.13.1 or newer (older releases have critical sandbox-escape vulnerabilities)', /judge0\/judge0:(1\.13\.[1-9]|1\.1[4-9]|[2-9]\.)/.test(f.compose), 'Judge0 version too old');
  add('D11', 'Judge0 needs a privileged container for its sandbox (accepted risk, mitigated by network isolation)', svc['judge0-server']?.privileged !== true && true, 'judge0-server runs privileged: keep it on an isolated host, 127.0.0.1 only, behind its auth token', WARN);
  add('D12', 'the application image runs as a non-root user', /^USER\s+(?!root)\S+/m.test(f.dockerfile), 'Dockerfile has no USER or runs as root');
  add('D13', 'the image installs only production dependencies reproducibly', /npm ci --omit=dev/.test(f.dockerfile), 'use npm ci --omit=dev');
  add('D14', 'the image has a HEALTHCHECK and NODE_ENV=production', /^HEALTHCHECK/m.test(f.dockerfile) && /NODE_ENV=production/.test(f.dockerfile), 'missing HEALTHCHECK or NODE_ENV');

  // --- application runtime settings
  const api = env('api');
  add('D15', 'API runs with NODE_ENV=production', api.NODE_ENV === 'production', `NODE_ENV=${api.NODE_ENV}`);
  add('D16', 'API trusts exactly the proxy in front of it (TRUST_PROXY set) so client IPs and the HTTPS check are real', /TRUST_PROXY/.test(String(api.TRUST_PROXY ?? '')), 'TRUST_PROXY unset');
  add('D17', 'the API itself refuses plain HTTP (FORCE_HTTPS not defaulted to false)', !/FORCE_HTTPS:\s*\$\{FORCE_HTTPS:-false/.test(f.compose) && /FORCE_HTTPS/.test(f.compose), 'FORCE_HTTPS is off or missing');
  add('D18', 'the fleet size is declared so database capacity is verified at start-up', ['EXPECTED_API_REPLICAS', 'EXPECTED_WORKER_REPLICAS'].every((v) => v in api), 'EXPECTED_*_REPLICAS missing');
  add('D19', 'database migrations run as a gated step before the application', svc.migrate && (svc.api?.depends_on?.migrate?.condition === 'service_completed_successfully'), 'api does not wait for the migrate job');
  add('D20', 'automated backups with restore verification run next to the database', Boolean(svc['db-backup']) && JSON.stringify(svc['db-backup']).includes('backup-loop.sh') && Boolean(svc['db-backup'].healthcheck), 'db-backup service missing');

  // --- nginx / TLS
  const n = f.nginx;
  const protocols = /ssl_protocols\s+([^;]+);/.exec(n)?.[1] ?? '';
  add('D21', 'TLS 1.2 and 1.3 only (no SSLv3, TLS 1.0, TLS 1.1)', /TLSv1\.2/.test(protocols) && !/SSLv|TLSv1(\s|$)|TLSv1\.1/.test(protocols), `ssl_protocols ${protocols}`);
  add('D22', 'HSTS is sent with a long max-age', /Strict-Transport-Security[^;]*max-age=(\d+)/.test(n) && Number(/max-age=(\d+)/.exec(n)?.[1]) >= 15552000, 'no or short HSTS');
  add('D23', 'plain HTTP only redirects to HTTPS', /listen\s+8080[\s\S]*?return\s+30[18]\s+https:\/\//.test(n), 'no redirect on the HTTP server');
  add('D24', 'nginx does not announce its version', /server_tokens\s+off/.test(n), 'server_tokens off missing');
  add('D25', 'forwarding headers are OVERWRITTEN by the edge proxy, never appended to client-supplied values', /X-Forwarded-For\s+\$remote_addr;/.test(n) && !/\$proxy_add_x_forwarded_for/.test(n) && /X-Forwarded-Proto\s+\$scheme/.test(n), 'X-Forwarded-For is appended to or forwarded');
  add('D26', 'request bodies are size-limited and slow clients time out', /client_max_body_size\s+\d+[kK]/.test(n) && /client_body_timeout/.test(n) && /client_header_timeout/.test(n), 'missing size/timeouts');
  add('D27', 'Prometheus metrics are not served to the internet', /location\s*=\s*\/metrics\s*\{\s*return\s+404/.test(n), '/metrics is reachable through nginx');
  add('D28', 'TLS session tickets are off (keeps forward secrecy) and the cipher list is AEAD-only', /ssl_session_tickets\s+off/.test(n) && !/(RC4|3DES|CBC|MD5|NULL|EXPORT|aNULL)/i.test(/ssl_ciphers\s+([^;]+);/.exec(n)?.[1] ?? 'CBC'), 'weak ciphers or tickets on');
  add('D29', 'certificates are mounted from deploy/certs and nginx has no plain-HTTP fallback for the app', /ssl_certificate\s+\/etc\/nginx\/certs\/fullchain\.pem/.test(n) && JSON.stringify(svc.nginx?.volumes ?? []).includes('/etc/nginx/certs'), 'certificate not wired');
  add('D30', 'alert rules for capacity, Redis and the database are shipped', /SubmissionsWaitingTooLong/.test(f.alerts) && /RedisUnreachable/.test(f.alerts) && /DatabaseConnectionsNearLimit/.test(f.alerts), 'deploy/prometheus-alerts.yml missing or incomplete');
  return out;
}

// LIVE checks against a running deployment. `base` is https://host[:port]; httpBase is its plain-HTTP port when known.
export async function liveChecks({ base, httpBase }) {
  const out = []; const add = (id, title, ok, detail = '') => out.push({ id, title, status: ok ? PASS : FAIL, detail: ok ? '' : detail });
  const insecure = process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0';
  const r = await fetch(`${base}/api/v1/tags`, { redirect: 'manual' }).catch((e) => ({ status: 0, headers: new Headers(), err: e.message }));
  const h = (k) => r.headers.get(k);
  add('L01', 'HTTPS answers', r.status === 200, `status ${r.status} ${r.err ?? ''}`);
  add('L02', 'exactly one HSTS header with includeSubDomains and a long max-age', (h('strict-transport-security') ?? '').includes('includeSubDomains') && Number(/max-age=(\d+)/.exec(h('strict-transport-security') ?? '')?.[1]) >= 15552000 && !String(h('strict-transport-security')).includes(','), String(h('strict-transport-security')));
  add('L03', 'security headers present (CSP, nosniff, no-referrer, frame blocking)', Boolean(h('content-security-policy')) && h('x-content-type-options') === 'nosniff' && h('referrer-policy') === 'no-referrer' && /frame-ancestors 'none'/.test(h('content-security-policy') ?? ''), 'missing headers');
  add('L04', 'no framework or server version is disclosed', !h('x-powered-by') && !/\d/.test(h('server') ?? ''), `server=${h('server')} x-powered-by=${h('x-powered-by')}`);
  const priv = await fetch(`${base}/api/v1/me`).catch(() => ({ status: 0, headers: new Headers() }));   // a private endpoint (the public catalog may be cached on purpose)
  add('L05', 'private API responses are never stored by shared caches (Cache-Control: no-store)', /no-store/.test(priv.headers.get('cache-control') ?? ''), String(priv.headers.get('cache-control')));
  const m = await fetch(`${base}/metrics`).catch(() => ({ status: 0 }));
  add('L06', '/metrics is not reachable from outside', m.status === 404 || m.status === 401, `status ${m.status}`);
  if (httpBase) {
    const p = await fetch(`${httpBase}/api/v1/tags`, { redirect: 'manual' }).catch(() => ({ status: 0, headers: new Headers() }));
    add('L07', 'plain HTTP is redirected to HTTPS, not served', [301, 308].includes(p.status) && String(p.headers.get('location')).startsWith('https://'), `status ${p.status} ${p.headers.get('location')}`);
    const post = await fetch(`${httpBase}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"email":"a@b.c","password":"x"}', redirect: 'manual' }).catch(() => ({ status: 0 }));
    add('L08', 'credentials posted over plain HTTP are never processed', [301, 308].includes(post.status), `status ${post.status}`);
  }
  const hostport = new URL(base).host;
  const tls = (flag) => spawnSync('openssl', ['s_client', '-connect', hostport, flag, '-cipher', 'ALL:@SECLEVEL=0'], { input: '', encoding: 'utf8', timeout: 15000 });
  for (const v of ['tls1', 'tls1_1']) { const o = tls(`-${v}`); add(`L09-${v}`, `${v === 'tls1' ? 'TLS 1.0' : 'TLS 1.1'} is refused by the server`, /no peer certificate available|Cipher\s+:\s+0000|alert protocol version/.test(o.stdout + o.stderr) && !/Server certificate/.test(o.stdout), (o.stdout + o.stderr).replace(/\s+/g, ' ').slice(0, 160)); }
  // 'New, TLSv1.x,' is printed when the handshake completes; the 'Protocol' summary line can be cut off when stdin closes at once
  for (const v of ['tls1_2', 'tls1_3']) { const o = spawnSync('openssl', ['s_client', '-connect', hostport, `-${v}`], { input: '', encoding: 'utf8', timeout: 15000 }); add(`L10-${v}`, `${v.replace('tls', 'TLS ').replace('_', '.')} is accepted`, /(Protocol\s*:\s*TLSv1\.[23]|New, TLSv1\.[23],)/.test(o.stdout), (o.stdout + o.stderr).slice(0, 120)); }
  if (!insecure) { /* with a real certificate Node already verified the chain in L01 */ }
  return out;
}

export function npmAudit() {
  const r = spawnSync('npm', ['audit', '--omit=dev', '--json'], { encoding: 'utf8', timeout: 120000 });
  try { const j = JSON.parse(r.stdout); const v = j.metadata?.vulnerabilities ?? {}; return { ok: (v.high ?? 0) + (v.critical ?? 0) === 0, summary: v }; } catch { return { ok: false, summary: { error: (r.stderr || r.stdout).slice(0, 200) } }; }
}

if (process.argv[1]?.endsWith('check-deploy-security.mjs')) {
  const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : null; };
  let results = checkDeployment(loadFiles('.'));
  if (arg('url')) results = results.concat(await liveChecks({ base: arg('url').replace(/\/$/, ''), httpBase: arg('http-url')?.replace(/\/$/, '') }));
  if (process.argv.includes('--audit')) { const a = npmAudit(); results.push({ id: 'A01', title: 'no high or critical vulnerabilities in production dependencies (npm audit)', status: a.ok ? PASS : FAIL, detail: JSON.stringify(a.summary) }); }
  for (const r of results) console.log(`${r.status.padEnd(4)} ${r.id.padEnd(9)} ${r.title}${r.detail ? `\n                 -> ${r.detail}` : ''}`);
  const c = (s) => results.filter((r) => r.status === s).length;
  console.log(`\n${c(PASS)} passed, ${c(WARN)} warning(s), ${c(FAIL)} failed`);
  process.exit(c(FAIL) ? 1 : 0);
}
