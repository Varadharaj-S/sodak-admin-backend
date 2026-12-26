// Requirement 13: deployment security checks. The checker must pass on the shipped files AND fail when each protection is removed.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkDeployment, loadFiles } from '../scripts/check-deploy-security.mjs';

const files = loadFiles('.');
const run = (mut) => checkDeployment({ ...files, ...mut });
const failed = (res) => res.filter((r) => r.status === 'FAIL').map((r) => r.id);

describe('deployment security checks', () => {
  it('pass on the shipped configuration (only the documented Judge0 privileged-container warning remains)', () => {
    const res = run({});
    assert.deepEqual(failed(res), [], JSON.stringify(res.filter((r) => r.status === 'FAIL')));
    assert.deepEqual(res.filter((r) => r.status === 'WARN').map((r) => r.id), ['D11']);
    assert.ok(res.length >= 30);
  });

  const mutations = {
    'Redis published to the internet': [{ compose: files.compose.replace(/^  app-redis:/m, '  app-redis:\n    ports: ["6379:6379"]') }, 'D01'],
    'database published to the internet': [{ compose: files.compose.replace(/^  app-db:/m, '  app-db:\n    ports: ["5432:5432"]') }, 'D01'],
    'Judge0 bound to all interfaces': [{ compose: files.compose.replace('127.0.0.1:2358:2358', '2358:2358') }, 'D02'],
    'JWT secret given a default': [{ compose: files.compose.replace('${JWT_SECRET:?run node scripts/init-secrets.js first}', '${JWT_SECRET:-changeme}') }, 'D04-JWT_SECRET'],
    'database password given a default': [{ compose: files.compose.replace(/\$\{APP_DB_PASSWORD:\?[^}]*\}/g, 'sodak') }, 'D04-APP_DB_PASSWORD'],
    'Redis without a password': [{ compose: files.compose.replace('"--requirepass", ', '"--loglevel", ') }, 'D05'],
    'a real secret committed in .env.example': [{ envExample: `${files.envExample}\nAPP_DB_PASSWORD=hunter2hunter2\n` }, 'D06'],
    'JWT secret validation removed': [{ envJs: files.envJs.replace("startsWith('change-me')", 'false') }, 'D07'],
    '.env not excluded from the image': [{ dockerignore: files.dockerignore.replace('.env\n', '') }, 'D08'],
    'floating image tag': [{ compose: files.compose.replace('redis:7.2.4', 'redis:latest') }, 'D09'],
    'old Judge0 version': [{ compose: files.compose.replace(/judge0\/judge0:1\.13\.1/g, 'judge0/judge0:1.13.0') }, 'D10'],
    'container runs as root': [{ dockerfile: files.dockerfile.replace('USER node\n', '') }, 'D12'],
    'dev dependencies in the image': [{ dockerfile: files.dockerfile.replace('npm ci --omit=dev', 'npm install') }, 'D13'],
    'API not in production mode': [{ compose: files.compose.replace('NODE_ENV: production', 'NODE_ENV: development') }, 'D15'],
    'HTTPS enforcement disabled by default': [{ compose: files.compose.replace('${FORCE_HTTPS:-true}', '${FORCE_HTTPS:-false}') }, 'D17'],
    'migrations not gated': [{ compose: files.compose.replace('condition: service_completed_successfully', 'condition: service_started') }, 'D19'],
    'TLS 1.0 enabled': [{ nginx: files.nginx.replace('TLSv1.2 TLSv1.3', 'TLSv1 TLSv1.1 TLSv1.2 TLSv1.3') }, 'D21'],
    'HSTS removed': [{ nginx: files.nginx.replace(/add_header Strict-Transport-Security[^\n]*\n/, '') }, 'D22'],
    'HTTP served instead of redirected': [{ nginx: files.nginx.replace(/return 308 https:\/\/\$host\$request_uri;/, 'proxy_pass http://sodak_api;') }, 'D23'],
    'nginx version disclosed': [{ nginx: files.nginx.replace('server_tokens off;', 'server_tokens on;') }, 'D24'],
    'client X-Forwarded-For appended (spoofable)': [{ nginx: files.nginx.replace('X-Forwarded-For $remote_addr;', 'X-Forwarded-For $proxy_add_x_forwarded_for;') }, 'D25'],
    'no body size limit': [{ nginx: files.nginx.replace('client_max_body_size 256k;', '') }, 'D26'],
    '/metrics exposed through nginx': [{ nginx: files.nginx.replace('location = /metrics { return 404; }', '') }, 'D27'],
    'weak cipher added': [{ nginx: files.nginx.replace('ssl_ciphers ', 'ssl_ciphers AES128-SHA:CBC:') }, 'D28'],
    'session tickets on': [{ nginx: files.nginx.replace('ssl_session_tickets off;', 'ssl_session_tickets on;') }, 'D28'],
  };
  for (const [name, [mut, id]] of Object.entries(mutations)) {
    it(`detects: ${name}`, () => {
      assert.notEqual(JSON.stringify(mut), JSON.stringify({}), 'mutation applied');
      const key = Object.keys(mut)[0]; assert.notEqual(mut[key], files[key], `the mutation changed ${key} (otherwise this test proves nothing)`);
      assert.ok(failed(run(mut)).includes(id), `${id} should fail; failed: ${failed(run(mut))}`);
    });
  }
});
