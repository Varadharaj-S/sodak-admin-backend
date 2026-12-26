// Creates .env and judge0/judge0.conf with random secrets. Safe to run again: it never overwrites a secret that is already set.
// Needs only Node (no npm install):  node scripts/init-secrets.js
import crypto from 'node:crypto';
import fs from 'node:fs';

const rand = (bytes) => crypto.randomBytes(bytes).toString('hex');

// 1) Judge0 config
const conf = 'judge0/judge0.conf';
let token;
if (fs.existsSync(conf)) {
  token = fs.readFileSync(conf, 'utf8').match(/^AUTHN_TOKEN=(.+)$/m)?.[1];
  console.log(`${conf} already exists, keeping its secrets.`);
} else {
  token = rand(18);
  fs.writeFileSync(conf, fs.readFileSync('judge0/judge0.conf.example', 'utf8')
    .replace('__REDIS_PASSWORD__', rand(18)).replace('__POSTGRES_PASSWORD__', rand(18)).replace('__AUTHN_TOKEN__', token));
  console.log(`Created ${conf}`);
}

// 2) .env for this app and for docker compose
let env = fs.existsSync('.env') ? fs.readFileSync('.env', 'utf8') : fs.readFileSync('.env.example', 'utf8');
const get = (k) => env.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1] ?? '';
const set = (k, v) => { env = new RegExp(`^${k}=.*$`, 'm').test(env) ? env.replace(new RegExp(`^${k}=.*$`, 'm'), `${k}=${v}`) : `${env.trimEnd()}\n${k}=${v}\n`; };
if (!get('JWT_SECRET') || get('JWT_SECRET').startsWith('change-me')) set('JWT_SECRET', rand(48));
if (!get('APP_DB_PASSWORD')) set('APP_DB_PASSWORD', rand(18));
if (!get('APP_REDIS_PASSWORD')) set('APP_REDIS_PASSWORD', rand(18));
if (!get('JUDGE0_URL')) set('JUDGE0_URL', 'http://localhost:2358'); // used by `npm start` on your own machine; compose overrides it
set('JUDGE0_AUTH_TOKEN', token);
fs.writeFileSync('.env', env);
console.log('Created/updated .env (JWT_SECRET, APP_DB_PASSWORD, APP_REDIS_PASSWORD, JUDGE0_AUTH_TOKEN).\n');
console.log('Server:        docker compose up -d --build');
console.log('Your laptop:   npm run setup   (starts only Judge0), then npm start');
