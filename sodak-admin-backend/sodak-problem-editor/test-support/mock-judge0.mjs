// A stand-in for the Judge0 CE HTTP API, used only by `npm test` so tests run without Docker.
// It speaks the real protocol (base64, batch submit, polling, auth header, status ids) and really executes
// Python and Node code. It is NOT a sandbox and is never used by the app itself.
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const TOKEN = process.argv[3] || 'tok';
const store = new Map(); let n = 0;
// Test instrumentation (GET /__stats, POST /__reset): what Judge0 itself experienced, independent of what the app believes.
// A batch is "in flight" from its POST until every one of its testcases has finished executing.
const stats = { batches: 0, executions: 0, inflightBatches: 0, peakInflightBatches: 0 };
const reset = () => { Object.assign(stats, { batches: 0, executions: 0, inflightBatches: 0, peakInflightBatches: 0 }); };
const dec = (s) => Buffer.from(s || '', 'base64').toString('utf8');
const enc = (s) => Buffer.from(s || '', 'utf8').toString('base64');

// Test hook: a source containing "MOCK_DELAY_MS=<n>" makes the mock take n ms longer, but only for non-sample inputs
// (sample inputs of the seeded problems are 4 and 7), so a Run stays fast while the official judging is slow.
function execute(sub) {
  const src0 = dec(sub.source_code), stdin0 = dec(sub.stdin).trim();
  const delay = Number(src0.match(/MOCK_DELAY_MS=(\d+)/)?.[1] ?? 0);
  const later = (r) => (delay && !['4', '7'].includes(stdin0) ? new Promise((ok) => setTimeout(() => ok(r), delay)) : r);
  return run(sub).then(later);
}

function run(sub) {
  return new Promise((resolve) => {
    const src = dec(sub.source_code), stdin = dec(sub.stdin);
    if (src.includes('COMPILE_ERROR_MARKER')) return resolve({ status: { id: 6, description: 'Compilation Error' }, compile_output: enc('main.cpp:1: error: boom') });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-'));
    const file = path.join(dir, sub.language_id === 63 ? 'a.js' : 'a.py'); fs.writeFileSync(file, src);
    const child = spawn(sub.language_id === 63 ? 'node' : 'python3', [file]);
    let out = '', err = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, Math.max(500, sub.cpu_time_limit * 1000));
    child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (err += d));
    child.stdin.on('error', () => {}); child.stdin.end(stdin);
    child.on('close', (code) => {
      clearTimeout(timer); fs.rmSync(dir, { recursive: true, force: true });
      if (timedOut) return resolve({ status: { id: 5, description: 'Time Limit Exceeded' }, stdout: enc(out), time: String(sub.cpu_time_limit), memory: 3000 });
      if (code !== 0) return resolve({ status: { id: 11, description: 'Runtime Error (NZEC)' }, stdout: enc(out), stderr: enc(err), time: '0.02', memory: 4000 });
      resolve({ status: { id: 3, description: 'Accepted' }, stdout: enc(out), stderr: '', time: '0.021', memory: 3456 });
    });
  });
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); const send = (c, b) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
  if (req.headers['x-auth-token'] !== TOKEN) return send(401, { error: 'authentication failed' });
  let body = ''; req.on('data', (d) => (body += d)); req.on('end', () => {
    if (u.pathname === '/__stats') return send(200, stats);
    if (u.pathname === '/__reset') { reset(); return send(200, stats); }
    if (req.method === 'GET' && u.pathname === '/languages') return send(200, [71, 63, 54, 50, 62].map((id) => ({ id, name: `lang ${id}` })));
    if (req.method === 'POST' && u.pathname === '/submissions/batch') {
      if (u.searchParams.get('base64_encoded') !== 'true') return send(400, { error: 'expected base64' });
      const { submissions } = JSON.parse(body);
      if (submissions.length > 20) return send(422, { error: 'batch too large' });
      stats.batches++; stats.inflightBatches++; stats.peakInflightBatches = Math.max(stats.peakInflightBatches, stats.inflightBatches);
      let left = submissions.length;
      return send(201, submissions.map((s) => {
        const t = `tok-${++n}`; store.set(t, { status: { id: 2, description: 'Processing' } }); stats.executions++;
        execute(s).then((r) => { store.set(t, r); if (--left === 0) stats.inflightBatches--; }); return { token: t };
      }));
    }
    if (req.method === 'GET' && u.pathname === '/submissions/batch') {
      return send(200, { submissions: u.searchParams.get('tokens').split(',').map((t) => ({ token: t, ...store.get(t) })) });
    }
    send(404, { error: 'not found' });
  });
});
server.listen(Number(process.argv[2] || 0), () => console.log(`PORT=${server.address().port}`));
