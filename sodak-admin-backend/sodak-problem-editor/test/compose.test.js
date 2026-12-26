// Guards the deployment files. A duplicate key (for example a second `app-db:`) is an error here, as it is for Docker Compose.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import YAML from 'yaml';

const text = fs.readFileSync('docker-compose.yml', 'utf8');
const compose = YAML.parse(text, { merge: true, uniqueKeys: true }); // throws on duplicate keys
const services = compose.services;

describe('docker-compose.yml', () => {
  it('has no duplicate keys and declares each service exactly once', () => {
    for (const name of Object.keys(services)) {
      assert.equal((text.match(new RegExp(`^  ${name}:`, 'gm')) || []).length, 1, `service ${name} is declared more than once`);
    }
    assert.deepEqual(Object.keys(services).sort(), ['api', 'app-db', 'app-redis', 'db-backup', 'judge0-db', 'judge0-redis', 'judge0-server', 'judge0-workers', 'migrate', 'nginx', 'scheduler', 'worker']);
  });
  it('only depends on services that exist', () => {
    for (const [name, svc] of Object.entries(services)) {
      const deps = Array.isArray(svc.depends_on) ? svc.depends_on : Object.keys(svc.depends_on ?? {});
      for (const d of deps) assert.ok(services[d], `${name} depends on missing service ${d}`);
    }
  });
  it('keeps the api scalable: no published port on api, worker or scheduler; nginx is the one public entry', () => {
    for (const n of ['api', 'worker', 'scheduler']) assert.equal(services[n].ports, undefined, `${n} must not publish a host port (it could not be scaled)`);
    assert.deepEqual(services.nginx.ports, ['${HTTP_PORT:-80}:8080', '${HTTPS_PORT:-443}:8443']); // 80 only redirects; 443 is the entry point
    assert.equal(services.worker.healthcheck.disable, true); assert.equal(services.scheduler.healthcheck.disable, true);
  });
  it('runs one image in three roles and trusts the proxy', () => {
    assert.deepEqual(['api', 'worker', 'scheduler'].map((n) => services[n].environment.ROLE), ['api', 'worker', 'scheduler']);
    assert.match(String(services.api.environment.TRUST_PROXY), /:-1/);
    assert.equal(services['judge0-server'].image, 'judge0/judge0:1.13.1'); // pinned: older Judge0 versions have critical vulnerabilities
    assert.equal(services['judge0-server'].ports[0].startsWith('127.0.0.1:'), true); // Judge0 is never exposed to the internet
  });
  it('only uses ${VARIABLES} that init-secrets.js or .env.example provide', () => {
    const provided = new Set([...fs.readFileSync('.env.example', 'utf8').matchAll(/^([A-Z0-9_]+)=/gm)].map((m) => m[1]));
    for (const v of ['JWT_SECRET', 'JUDGE0_AUTH_TOKEN']) provided.add(v);
    const used = [...text.matchAll(/\$\{([A-Z0-9_]+)/g)].map((m) => m[1]);
    assert.ok(used.length > 5);
    for (const v of new Set(used)) assert.ok(provided.has(v), `${v} is used in docker-compose.yml but not documented in .env.example`);
    const init = fs.readFileSync('scripts/init-secrets.js', 'utf8');
    for (const v of ['JWT_SECRET', 'APP_DB_PASSWORD', 'APP_REDIS_PASSWORD']) assert.ok(init.includes(v), `init-secrets.js does not create ${v}`);
  });
  it('points nginx at the api service and never ships secrets in the image', () => {
    assert.match(fs.readFileSync('deploy/nginx.conf', 'utf8'), /server api:3000/);
    const ignore = fs.readFileSync('.dockerignore', 'utf8');
    for (const f of ['.env', 'judge0/judge0.conf', 'node_modules']) assert.ok(ignore.includes(f), `.dockerignore must exclude ${f}`);
  });
});
