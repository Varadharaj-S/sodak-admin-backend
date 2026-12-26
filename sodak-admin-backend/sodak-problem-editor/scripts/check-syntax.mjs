// Syntax gate:  node scripts/check-syntax.mjs
// Parses every JavaScript file (node --check), every shell script (bash -n / sh -n), every YAML file, every JSON file, and validates the
// migration file naming. Exit code 1 on any problem. Nothing is executed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { loadMigrations } from '../src/config/migrator.js';

const SKIP = new Set(['node_modules', '.git', '.data', 'backups', 'coverage']);
const files = [];
(function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (SKIP.has(e.name)) continue; const p = path.join(d, e.name); e.isDirectory() ? walk(p) : files.push(p); } })('.');

const problems = []; const counts = { js: 0, sh: 0, yaml: 0, json: 0 };
for (const f of files) {
  const ext = path.extname(f);
  if (['.js', '.mjs', '.cjs'].includes(ext)) {
    counts.js++; const r = spawnSync('node', ['--check', f], { encoding: 'utf8' });
    if (r.status !== 0) problems.push(`${f}: ${r.stderr.split('\n').slice(0, 3).join(' ')}`);
  } else if (ext === '.sh') {
    counts.sh++; const shell = /^#!.*\bbash\b/.test(fs.readFileSync(f, 'utf8').split('\n')[0]) ? 'bash' : 'sh';
    const r = spawnSync(shell, ['-n', f], { encoding: 'utf8' }); if (r.status !== 0) problems.push(`${f}: ${r.stderr.trim()}`);
  } else if (['.yml', '.yaml'].includes(ext)) {
    counts.yaml++; try { YAML.parse(fs.readFileSync(f, 'utf8'), { merge: true, uniqueKeys: true }); } catch (e) { problems.push(`${f}: ${e.message.split('\n')[0]}`); }
  } else if (ext === '.json') {
    counts.json++; try { JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { problems.push(`${f}: ${e.message}`); }
  }
}
try { loadMigrations(); } catch (e) { problems.push(`db/migrations: ${e.message}`); }
console.log(`checked ${counts.js} JavaScript, ${counts.sh} shell, ${counts.yaml} YAML, ${counts.json} JSON files and the migration sequence`);
for (const p of problems) console.log(`FAIL ${p}`);
console.log(problems.length ? `${problems.length} problem(s)` : 'all syntax checks passed');
process.exit(problems.length ? 1 : 0);
