import crypto from 'node:crypto';
import { promisify } from 'node:util';

// scrypt runs in libuv's thread pool, so hashing never blocks the event loop (pure-JS bcrypt does).
// Parameters follow the OWASP minimum for scrypt: N=2^15, r=8, p=3 (about 32 MiB per hash).
const scrypt = promisify(crypto.scrypt);
const N = 32768, R = 8, P = 3, KEYLEN = 32;
const opts = { N, r: R, p: P, maxmem: 128 * N * R * 2 };

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, KEYLEN, opts);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const [alg, n, r, p, salt, hash] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, { N: +n, r: +r, p: +p, maxmem: 128 * +n * +r * 2 });
  return crypto.timingSafeEqual(key, expected);
}

// Verified against this when the email is unknown, so "no such user" costs the same time as "wrong password".
export const DUMMY_HASH = await hashPassword('dummy-password-for-timing');
