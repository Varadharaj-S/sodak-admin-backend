import { api, signOut, tokens } from './api.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const titleCase = (s) => s.charAt(0) + s.slice(1).toLowerCase();

export const VERDICT_LABEL = {
  ACCEPTED: 'Accepted', WRONG_ANSWER: 'Wrong answer', TLE: 'Time limit exceeded', MLE: 'Memory limit exceeded',
  RUNTIME_ERROR: 'Runtime error', COMPILATION_ERROR: 'Compilation error', INTERNAL_ERROR: 'Judge error',
};
export const STATUS_LABEL = { PASSED: 'Passed', WRONG_ANSWER: 'Wrong answer', TLE: 'Time limit exceeded', MLE: 'Memory limit exceeded', RUNTIME_ERROR: 'Runtime error', INTERNAL_ERROR: 'Judge error' };

const inline = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
export function renderRich(text = '') {
  return text.split(/\n{2,}/).map((block) => {
    if (block.startsWith('## ')) {
      const [head, ...rest] = block.split('\n');
      return `<h3>${esc(head.slice(3))}</h3>${rest.length ? renderRich(rest.join('\n')) : ''}`;
    }
    const lines = block.split('\n');
    if (lines.every((l) => l.startsWith('- '))) return `<ul>${lines.map((l) => `<li>${inline(l.slice(2))}</li>`).join('')}</ul>`;
    return `<p>${inline(block).replace(/\n/g, '<br>')}</p>`;
  }).join('');
}

export function progressMark(progress) {
  if (progress === 'SOLVED') return '<svg class="mark" viewBox="0 0 20 20" role="img" aria-label="Solved"><circle cx="10" cy="10" r="9" fill="#0e7c86"/><path d="M5.8 10.4l2.8 2.8 5.6-6" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  if (progress === 'ATTEMPTED') return '<svg class="mark" viewBox="0 0 20 20" role="img" aria-label="Attempted"><circle cx="10" cy="10" r="8.2" fill="none" stroke="#b4c0cb" stroke-width="1.6"/><path d="M10 1.8a8.2 8.2 0 0 1 0 16.4z" fill="#b4c0cb"/></svg>';
  return '<svg class="mark" viewBox="0 0 20 20" role="img" aria-label="Not started"><circle cx="10" cy="10" r="8.2" fill="none" stroke="#d6dde4" stroke-width="1.6"/></svg>';
}

export async function renderHeader(active) {
  const host = document.getElementById('site-header');
  let right = `<a href="/login.html?next=${encodeURIComponent(location.pathname)}">Sign in</a>`;
  if (tokens.get()) {
    try {
      const me = await api('/me');
      right = `<span class="who">${esc(me.firstName || me.email)}</span><button class="btn quiet" id="signout" type="button">Sign out</button>`;
    } catch { /* anonymous */ }
  }
  host.innerHTML = `<a class="brand" href="/">Sodak<span>.</span></a>
    <nav class="nav"><a href="/" ${active === 'problems' ? 'aria-current="page"' : ''}>Problems</a>${right}</nav>`;
  host.querySelector('#signout')?.addEventListener('click', async () => { await signOut(); location.reload(); });
}
