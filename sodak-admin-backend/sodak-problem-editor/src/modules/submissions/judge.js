import { env } from '../../config/env.js';
import { execDuration } from '../../config/metrics.js';
import { getExecutor } from '../../execution/executionFactory.js';

// Trailing spaces and the final newline do not matter when comparing outputs.
const normalize = (s) => (s ?? '').replace(/\r\n/g, '\n').split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').trim();

// Runs `source` against every testcase and compares outputs. Shared by the sync "run" and the background worker.
export async function evaluate(problem, language, sourceCode, testcases, { priority = 0, maxWaitMs = 0, signal } = {}) {
  const executor = getExecutor();
  const timer = execDuration.startTimer({ executor: 'judge0' });
  let out;
  try {
    out = await executor.executeMany({
      judge0LanguageId: language.judge0LanguageId, sourceCode, inputs: testcases.map((t) => t.input_data),
      timeLimitMs: problem.time_limit_ms, memoryLimitMb: problem.memory_limit_mb, priority, maxWaitMs, signal,
    });
  } catch (err) {
    timer({ outcome: 'error' });
    throw err;
  }
  timer({ outcome: out.compileError ? 'compile_error' : 'ok' });
  if (out.compileError) return { compileError: out.compileError, cases: [] };
  const cases = testcases.map((tc, i) => {
    const r = out.results[i] ?? { status: 'INTERNAL_ERROR', stdout: '', stderr: 'No result', timeMs: 0, memoryKb: null };
    const status = r.status === 'OK' ? (normalize(r.stdout) === normalize(tc.expected_output) ? 'PASSED' : 'WRONG_ANSWER') : r.status;
    return { tc, status, stdout: r.stdout, stderr: r.stderr, timeMs: r.timeMs, memoryKb: r.memoryKb };
  });
  return { cases };
}

const VERDICT = { WRONG_ANSWER: 'WRONG_ANSWER', TLE: 'TLE', MLE: 'MLE', RUNTIME_ERROR: 'RUNTIME_ERROR', INTERNAL_ERROR: 'INTERNAL_ERROR' };

function verdictOf(cases) {
  if (cases.some((c) => c.status === 'INTERNAL_ERROR')) return 'INTERNAL_ERROR';
  const firstBad = cases.find((c) => c.status !== 'PASSED');
  return firstBad ? VERDICT[firstBad.status] ?? 'INTERNAL_ERROR' : 'ACCEPTED';
}

function scoreOf(problem, cases) {
  const passed = cases.filter((c) => c.status === 'PASSED');
  const totalMarks = cases.reduce((n, c) => n + c.tc.marks, 0);
  const ratio = totalMarks > 0 ? passed.reduce((n, c) => n + c.tc.marks, 0) / totalMarks : passed.length / (cases.length || 1);
  return Math.round(ratio * problem.max_score * 100) / 100;
}

// Turns an evaluation into what gets stored: the final submission fields plus per-testcase rows.
export function buildOutcome(problem, ev) {
  if (ev.compileError) {
    return { fin: { executionStatus: 'COMPLETED', verdict: 'COMPILATION_ERROR', score: 0, timeMs: null, memoryKb: null, compileOutput: ev.compileError }, results: [] };
  }
  const verdict = verdictOf(ev.cases);
  return {
    fin: {
      executionStatus: verdict === 'INTERNAL_ERROR' ? 'FAILED' : 'COMPLETED', verdict, score: scoreOf(problem, ev.cases),
      timeMs: Math.max(0, ...ev.cases.map((c) => c.timeMs || 0)),
      memoryKb: ev.cases.some((c) => c.memoryKb != null) ? Math.max(...ev.cases.map((c) => c.memoryKb || 0)) : null,
    },
    results: ev.cases.map((c) => ({
      testcaseId: c.tc.testcase_id, status: c.status, timeMs: c.timeMs, memoryKb: c.memoryKb, actualOutput: c.stdout, errorMessage: c.stderr || null,
    })),
  };
}

export const retryDelaySeconds = (attempt) => Math.min(60, 2 ** attempt * 2);
export const maxAttempts = () => env.maxAttempts;
