import { api } from './api.js';
import { esc, progressMark, renderHeader, titleCase } from './ui.js';

renderHeader('problems');

const state = { difficulty: '', tag: '', company: '', search: '', cursor: 0 };
const listEl = document.getElementById('list');
const countEl = document.getElementById('count');
const moreEl = document.getElementById('more');
let loaded = 0;
let token = 0;

const rowHtml = (p) => `
  <a class="row" href="/problems/${esc(p.slug)}">
    ${progressMark(p.progress)}
    <span class="title">${esc(p.title)}</span>
    <span class="tags">${p.tags.slice(0, 3).map((t) => `<span class="chip">${esc(t)}</span>`).join('')}</span>
    <span class="diff ${p.difficulty}">${titleCase(p.difficulty)}</span>
    <span class="score">${p.maxScore}</span>
  </a>`;

async function load(reset) {
  const mine = ++token;
  if (reset) { state.cursor = 0; loaded = 0; listEl.innerHTML = '<div class="state">Loading problems…</div>'; moreEl.hidden = true; }
  const q = new URLSearchParams({ limit: '12', cursor: String(state.cursor) });
  for (const k of ['difficulty', 'tag', 'company', 'search']) if (state[k]) q.set(k, state[k]);
  try {
    const data = await api(`/problems?${q}`);
    if (mine !== token) return;
    if (reset) listEl.innerHTML = '';
    if (reset && !data.items.length) listEl.innerHTML = '<div class="state">No problems match these filters. Clear a filter to see more.</div>';
    listEl.insertAdjacentHTML('beforeend', data.items.map(rowHtml).join(''));
    loaded += data.items.length;
    countEl.textContent = `${data.total} ${data.total === 1 ? 'problem' : 'problems'}`;
    state.cursor = data.nextCursor ?? 0;
    moreEl.hidden = data.nextCursor == null;
  } catch (e) {
    if (mine === token) listEl.innerHTML = `<div class="state">Could not load problems. ${esc(e.message)}</div>`;
  }
}

document.getElementById('more-btn').addEventListener('click', () => load(false));
document.querySelectorAll('#difficulty button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('#difficulty button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  state.difficulty = b.dataset.value;
  const preset = new URLSearchParams(location.search).get('company');
if (preset) { state.company = preset; document.getElementById('company').value = preset; }
load(true);
}));
document.getElementById('tag').addEventListener('change', (e) => { state.tag = e.target.value; load(true); });
document.getElementById('company').addEventListener('change', (e) => { state.company = e.target.value; load(true); });
let timer;
document.getElementById('search').addEventListener('input', (e) => {
  clearTimeout(timer);
  timer = setTimeout(() => { state.search = e.target.value.trim(); load(true); }, 250);
});

const [tags, companies] = await Promise.all([api('/tags', { auth: false }), api('/companies', { auth: false })]);
document.getElementById('tag').insertAdjacentHTML('beforeend', tags.items.map((t) => `<option value="${esc(t.name)}">${esc(t.name)} (${t.problemCount})</option>`).join(''));
document.getElementById('company').insertAdjacentHTML('beforeend', companies.items.map((c) => `<option value="${esc(c.slug)}">${esc(c.name)} (${c.problemCount})</option>`).join(''));
const preset = new URLSearchParams(location.search).get('company');
if (preset) { state.company = preset; document.getElementById('company').value = preset; }
load(true);
