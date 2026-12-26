import { api, tokens } from './api.js';
import { esc, renderHeader, renderRich, STATUS_LABEL, titleCase, VERDICT_LABEL } from './ui.js';

renderHeader('problems');

const $ = (id) => document.getElementById(id);
const slug = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop());
const loginUrl = `/login.html?next=${encodeURIComponent(location.pathname)}`;

const TEMPLATES = {
  python: 'import sys\n\ndef main():\n    data = sys.stdin.read().split()\n    # write your solution here\n\nmain()\n',
  javascript: "const data = require('fs').readFileSync(0, 'utf8').split(/\\s+/).filter(Boolean);\n// write your solution here\n",
  'c++': '#include <bits/stdc++.h>\nusing namespace std;\n\nint main() {\n    // write your solution here\n    return 0;\n}\n',
  c: '#include <stdio.h>\n\nint main() {\n    // write your solution here\n    return 0;\n}\n',
  java: 'import java.util.*;\n\npublic class Main {\n    public static void main(String[] args) {\n        Scanner in = new Scanner(System.in);\n        // write your solution here\n    }\n}\n',
};

let problem = null;
let verified = null; // { runId, languageId, code } from the last run that passed every sample
let busy = false;

const code = $('code');
const langSel = $('lang');
const currentLang = () => Number(langSel.value);
const signedIn = () => Boolean(tokens.get());
const trimEnd = (s) => String(s ?? '').replace(/\s+$/, '');

/* ---------- tabs ---------- */
function bindTabs(pairs, onShow) {
  pairs.forEach(([tab, pane]) => $(tab).addEventListener('click', () => {
    pairs.forEach(([t, p]) => { $(t).setAttribute('aria-selected', String(t === tab)); $(p).hidden = p !== pane; });
    onShow?.(tab);
  }));
}
bindTabs([['tab-problem', 'pane-problem'], ['tab-subs', 'pane-subs']], (t) => { if (t === 'tab-subs') loadSubmissions(); });
bindTabs([['tab-results', 'out-results'], ['tab-custom', 'out-custom']]);
const showResultsTab = () => $('tab-results').click();

/* ---------- problem statement ---------- */
function renderProblem(p) {
  document.title = `${p.title} · Sodak`;
  const constraints = (p.constraints || '').split('\n').filter(Boolean);
  $('pane-problem').innerHTML = `
    <h1 class="problem-title">${esc(p.title)}</h1>
    <div class="meta">
      <span class="diff ${p.difficulty}">${titleCase(p.difficulty)}</span>
      <span>${p.maxScore} points</span>
      ${p.tags.map((t) => `<span class="chip">${esc(t)}</span>`).join('')}
    </div>
    <div class="prose">
      ${renderRich(p.description)}
      ${constraints.length ? `<h3>Constraints</h3><ul class="limits">${constraints.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}
      <h3>Limits</h3>
      <ul class="limits"><li>Time: ${p.timeLimitMs / 1000} s per testcase</li><li>Memory: ${p.memoryLimitMb} MB</li></ul>
      <h3>Sample testcases</h3>
    </div>
    ${p.samples.map((s, i) => `
      <div class="sample">
        <header><span>Sample ${i + 1}</span><button class="btn quiet" type="button" data-sample="${i}">Try as custom input</button></header>
        <div class="io">
          <div><h4>Input</h4><pre class="block">${esc(trimEnd(s.input))}</pre></div>
          <div><h4>Output</h4><pre class="block">${esc(trimEnd(s.expectedOutput))}</pre></div>
        </div>
      </div>`).join('')}
    ${p.companies.length ? `<p class="company-line">Asked at ${p.companies.map((c) => `<a href="/?company=${esc(c.slug)}">${esc(c.name)}</a>${c.askedYear ? ` (${c.askedYear})` : ''}`).join(', ')}</p>` : ''}`;
  $('pane-problem').querySelectorAll('[data-sample]').forEach((b) => b.addEventListener('click', () => {
    $('custom-input').value = p.samples[Number(b.dataset.sample)].input;
    $('tab-custom').click();
    $('custom-input').focus();
  }));
}

/* ---------- editor ---------- */
const draftKey = (langId) => `sodak.draft.${slug}.${langId}`;
function templateFor(langId) {
  const l = problem.languages.find((x) => x.languageId === langId);
  return TEMPLATES[(l?.name || '').toLowerCase()] ?? '';
}
function loadCode() {
  let saved = null;
  try { saved = localStorage.getItem(draftKey(currentLang())); } catch { /* storage unavailable */ }
  code.value = saved ?? templateFor(currentLang());
  paintGutter();
  refreshVerify();
}
function paintGutter() {
  const n = code.value.split('\n').length;
  $('gutter').textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n');
  $('gutter').scrollTop = code.scrollTop;
}
let saveTimer;
code.addEventListener('input', () => {
  paintGutter();
  refreshVerify();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { try { localStorage.setItem(draftKey(currentLang()), code.value); } catch { /* ignore */ } }, 300);
});
code.addEventListener('scroll', () => { $('gutter').scrollTop = code.scrollTop; });
code.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run(false); return; }
  if (e.key === 'Tab') {
    e.preventDefault();
    code.setRangeText('    ', code.selectionStart, code.selectionEnd, 'end');
    code.dispatchEvent(new Event('input'));
  } else if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    const pos = code.selectionStart;
    const before = code.value.slice(0, pos);
    const indent = before.slice(before.lastIndexOf('\n') + 1).match(/^\s*/)[0];
    const extra = /[{:(\[]\s*$/.test(before.slice(before.lastIndexOf('\n') + 1)) ? '    ' : '';
    code.setRangeText(`\n${indent}${extra}`, pos, code.selectionEnd, 'end');
    code.dispatchEvent(new Event('input'));
  }
});

langSel.addEventListener('change', async () => {
  try { localStorage.setItem('sodak.lang', langSel.value); } catch { /* ignore */ }
  loadCode();
  if (signedIn()) api(`/me/problems/${slug}/language`, { method: 'PUT', body: { languageId: currentLang() } }).catch(() => {});
});

/* ---------- submit gate ---------- */
const isVerified = () => verified && verified.languageId === currentLang() && verified.code === code.value;
function refreshVerify() {
  const v = $('verify');
  const ok = isVerified();
  $('run-btn').disabled = busy || !problem;
  $('custom-run').disabled = busy || !problem;
  $('submit-btn').disabled = busy || !ok;
  v.classList.toggle('ok', Boolean(ok));
  if (!signedIn()) v.textContent = 'Sign in to run your code';
  else v.textContent = ok ? 'Samples passed. Ready to submit.' : 'Pass the samples to unlock Submit';
}
function setBusy(b) { busy = b; refreshVerify(); }

/* ---------- rendering results ---------- */
const block = (title, text) => `<div><h4>${title}</h4><pre class="block">${esc(trimEnd(text))}</pre></div>`;
function caseHtml(label, r) {
  const pass = r.status === 'PASSED';
  return `<div class="case ${pass ? 'pass' : 'fail'}">
    <header><span>${label} · ${STATUS_LABEL[r.status] ?? esc(r.status)}</span><span>${r.timeMs ?? 0} ms</span></header>
    <div class="io3">${block('Input', r.input)}${block('Expected', r.expectedOutput)}${block('Your output', r.actualOutput)}</div>
    ${r.stderr ? `<pre class="err">${esc(r.stderr)}</pre>` : ''}
  </div>`;
}
const signInNotice = () => `<p class="notice">Sign in to run and submit code. <a href="${loginUrl}">Sign in</a></p>`;
const errorNotice = (e) => (e.status === 401 ? signInNotice() : `<p class="notice bad">${esc(e.message)}</p>`);

function renderRun(r) {
  if (r.compileError) return `<p class="notice bad"><strong>Compilation error</strong></p><pre class="err">${esc(r.compileError)}</pre>`;
  const passed = r.results.filter((x) => x.passed).length;
  const head = r.passedAllSamples
    ? `<div class="verdict"><span class="word ACCEPTED">Samples passed</span><span class="facts">${passed} of ${r.results.length} · you can submit now</span></div>`
    : `<div class="verdict"><span class="word bad">${passed} of ${r.results.length} samples passed</span></div>`;
  return head + r.results.map((x, i) => caseHtml(`Sample ${i + 1}`, x)).join('');
}

function renderSubmission(s, maxScore) {
  const accepted = s.verdict === 'ACCEPTED';
  const cells = s.results.map((r) => {
    const cls = `${r.status === 'PASSED' ? 'PASSED' : 'fail'}${r.hidden ? ' hidden' : ''}`;
    return `<span class="cell ${cls}" title="Testcase ${r.order}${r.hidden ? ' (hidden)' : ''}: ${esc(STATUS_LABEL[r.status] ?? r.status)}">${r.order}</span>`;
  }).join('');
  const failedSamples = s.results.filter((r) => !r.hidden && r.status !== 'PASSED');
  return `
    <div class="verdict">
      <span class="word ${accepted ? 'ACCEPTED' : 'bad'}">${esc(VERDICT_LABEL[s.verdict] ?? s.verdict ?? 'Pending')}</span>
      <span class="facts">${s.score ?? 0} / ${maxScore} points${s.executionTimeMs != null ? ` · ${s.executionTimeMs} ms` : ''} · ${esc(s.language.name)}</span>
    </div>
    ${s.compileOutput ? `<pre class="err">${esc(s.compileOutput)}</pre>` : ''}
    ${cells ? `<div class="cells">${cells}</div><p class="legend">Dashed squares are hidden testcases. Their inputs and outputs stay private.</p>` : ''}
    ${failedSamples.map((r) => caseHtml(`Sample testcase ${r.order}`, { ...r, passed: false })).join('')}`;
}

/* ---------- actions ---------- */
async function run(custom) {
  if (busy || !problem) return;
  if (!signedIn()) { showResultsTab(); $('out-results').innerHTML = signInNotice(); return; }
  setBusy(true);
  const target = custom ? $('custom-out') : $('out-results');
  if (!custom) showResultsTab();
  target.innerHTML = '<p class="hint">Running…</p>';
  try {
    const body = { languageId: currentLang(), sourceCode: code.value };
    if (custom) body.customInput = $('custom-input').value;
    const r = await api(`/problems/${slug}/run`, { method: 'POST', body });
    if (custom) {
      target.innerHTML = r.compileError
        ? `<p class="notice bad"><strong>Compilation error</strong></p><pre class="err">${esc(r.compileError)}</pre>`
        : `<div class="case ${r.custom.status === 'OK' ? 'pass' : 'fail'}"><header><span>${r.custom.status === 'OK' ? 'Finished' : esc(STATUS_LABEL[r.custom.status] ?? r.custom.status)}</span><span>${r.custom.timeMs} ms</span></header>
           ${block('Output', r.custom.stdout)}${r.custom.stderr ? `<pre class="err">${esc(r.custom.stderr)}</pre>` : ''}</div>`;
    } else {
      target.innerHTML = renderRun(r);
      verified = r.passedAllSamples ? { runId: r.runId, languageId: currentLang(), code: body.sourceCode } : null;
    }
  } catch (e) {
    target.innerHTML = errorNotice(e);
  } finally {
    setBusy(false);
  }
}

async function submit() {
  if (busy || !isVerified()) return;
  setBusy(true);
  showResultsTab();
  $('out-results').innerHTML = '<p class="hint">Submitting…</p>';
  try {
    // 202 Accepted: the server queues the submission and a background worker judges it.
    const queued = await api(`/problems/${slug}/submissions`, {
      method: 'POST', body: { languageId: currentLang(), sourceCode: code.value, verifiedRunId: verified.runId },
      headers: { 'Idempotency-Key': crypto.randomUUID() },
    });
    let s = null;
    for (let i = 0; i < 12 && !s; i++) { // long poll: each call returns the moment judging finishes (max 25 s)
      const r = await api(`/submissions/${queued.submissionId}?wait=20`);
      $('out-results').innerHTML = `<p class="hint">${r.executionStatus === 'PROCESSING' ? 'Judging against every testcase…' : 'Waiting in the judging queue…'}</p>`;
      if (r.executionStatus === 'COMPLETED' || r.executionStatus === 'FAILED') s = r;
    }
    if (!s) throw new Error('Judging is taking longer than expected. Check My submissions in a moment.');
    $('out-results').innerHTML = renderSubmission(s, problem.maxScore);
    loadSubmissions();
  } catch (e) {
    if (e.code === 'RUN_REQUIRED') verified = null;
    $('out-results').innerHTML = errorNotice(e);
  } finally {
    setBusy(false);
  }
}
$('run-btn').addEventListener('click', () => run(false));
$('custom-run').addEventListener('click', () => run(true));
$('submit-btn').addEventListener('click', submit);

/* ---------- my submissions ---------- */
async function loadSubmissions() {
  const pane = $('pane-subs');
  if (!signedIn()) { pane.innerHTML = signInNotice(); return; }
  try {
    const { items } = await api(`/problems/${slug}/submissions`);
    if (!items.length) { pane.innerHTML = '<p class="hint">No submissions yet. Run your code, then submit it when the samples pass.</p>'; return; }
    pane.innerHTML = `<div id="sub-detail"></div>
      <table class="subs"><thead><tr><th>When</th><th>Language</th><th>Verdict</th><th>Score</th><th>Time</th></tr></thead><tbody>
      ${items.map((s) => `<tr class="pick" tabindex="0" data-id="${s.submissionId}">
        <td>${new Date(s.submittedAt).toLocaleString()}</td><td>${esc(s.language)}</td>
        <td><span class="pill ${s.verdict === 'ACCEPTED' ? 'ACCEPTED' : ''}">${esc(VERDICT_LABEL[s.verdict] ?? s.verdict ?? 'Pending')}</span></td>
        <td>${s.score ?? '-'}</td><td>${s.executionTimeMs != null ? `${s.executionTimeMs} ms` : '-'}</td></tr>`).join('')}
      </tbody></table>`;
    pane.querySelectorAll('tr.pick').forEach((tr) => {
      const open = () => openSubmission(Number(tr.dataset.id));
      tr.addEventListener('click', open);
      tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
    });
  } catch (e) {
    pane.innerHTML = errorNotice(e);
  }
}

async function openSubmission(id) {
  const box = $('sub-detail');
  box.innerHTML = '<p class="hint">Loading submission…</p>';
  try {
    const s = await api(`/submissions/${id}`);
    box.innerHTML = `<div class="detail">${renderSubmission(s, problem.maxScore)}
      <button class="btn" type="button" id="load-code">Load this code into the editor</button>
      <pre class="code">${esc(s.sourceCode)}</pre></div>`;
    $('load-code').addEventListener('click', () => {
      if ([...langSel.options].some((o) => Number(o.value) === s.language.languageId)) langSel.value = String(s.language.languageId);
      code.value = s.sourceCode;
      paintGutter();
      refreshVerify();
      $('tab-problem').click();
      code.focus();
    });
  } catch (e) {
    box.innerHTML = errorNotice(e);
  }
}

/* ---------- boot ---------- */
try {
  problem = await api(`/problems/${slug}`);
} catch (e) {
  $('pane-problem').innerHTML = `<h1 class="problem-title">${e.status === 404 ? 'Problem not found' : 'Could not load this problem'}</h1>
    <p class="hint">${esc(e.message)}</p><p><a href="/">Back to all problems</a></p>`;
}
if (problem) {
  renderProblem(problem);
  langSel.innerHTML = problem.languages.map((l) => `<option value="${l.languageId}">${esc(l.name)}${l.version ? ` (${esc(l.version)})` : ''}</option>`).join('');
  let remembered = null;
  try { remembered = Number(localStorage.getItem('sodak.lang')); } catch { /* ignore */ }
  const pick = [problem.preferredLanguageId, remembered].find((id) => id && problem.languages.some((l) => l.languageId === id)) ?? problem.languages[0]?.languageId;
  if (pick) langSel.value = String(pick);
  langSel.disabled = false;
  code.disabled = false;
  loadCode();
  if (signedIn()) loadSubmissions();
}
refreshVerify();
