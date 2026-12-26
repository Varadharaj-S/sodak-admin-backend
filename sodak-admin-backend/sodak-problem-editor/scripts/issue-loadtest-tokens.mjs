// Signs in the load-test fixture users (see prepare-loadtest.mjs) at a LOW, steady concurrency and writes their access tokens to a file,
// for  k6 -e TOKENS_FILE=... -e PROFILE=sync . Tokens live 15 minutes, so start the k6 run soon after.
//   node scripts/issue-loadtest-tokens.mjs https://127.0.0.1:8443 1000 /tmp/tokens.json [concurrency=3]
// Also registers every user in CONTEST_ID when given (env), so registration is not part of the burst either.
const [base, n = '1000', out = 'tokens.json', conc = '3'] = process.argv.slice(2);
process.env.NODE_TLS_REJECT_UNAUTHORIZED ??= '0';   // self-signed rehearsal certificate
import fs from 'node:fs';
const tokens = new Array(Number(n)); let next = 0, failed = 0; const t0 = Date.now();
const post = (path, token, body) => fetch(`${base}/api/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
await Promise.all(Array.from({ length: Number(conc) }, async () => {
  while (next < tokens.length) {
    const i = next++;
    try {
      const r = await post('/auth/login', null, { email: `load${String(i + 1).padStart(5, '0')}@loadtest.dev`, password: 'LoadTest#2026' });
      if (r.status !== 200) { failed++; continue; }
      tokens[i] = (await r.json()).accessToken;
      if (process.env.CONTEST_ID) await post(`/contests/${process.env.CONTEST_ID}/registrations`, tokens[i]);
    } catch { failed++; }
    if (i % 100 === 99) console.log(`${i + 1} done, ${failed} failed, ${Math.round((Date.now() - t0) / 1000)} s`);
  }
}));
fs.writeFileSync(out, JSON.stringify(tokens.filter(Boolean)));
console.log(`wrote ${tokens.filter(Boolean).length} tokens to ${out} in ${Math.round((Date.now() - t0) / 1000)} s (${failed} failed)`);
process.exit(failed ? 1 : 0);
