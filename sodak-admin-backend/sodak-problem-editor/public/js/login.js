import { api, saveSession, tokens } from './api.js';
import { renderHeader } from './ui.js';

renderHeader('');
const next = new URLSearchParams(location.search).get('next');
const safeNext = next && next.startsWith('/') && !next.startsWith('//') ? next : '/';
if (tokens.get()) location.replace(safeNext);

const form = document.getElementById('form');
const errorEl = document.getElementById('error');
let mode = 'login';

function setMode(m) {
  mode = m;
  const reg = m === 'register';
  document.getElementById('title').textContent = reg ? 'Create your account' : 'Sign in';
  document.getElementById('sub').textContent = reg ? 'Save your runs and track what you have solved.' : 'Welcome back. Pick up where you left off.';
  document.getElementById('names').hidden = !reg;
  document.getElementById('submit').textContent = reg ? 'Create account' : 'Sign in';
  document.getElementById('switch-text').textContent = reg ? 'Already have an account?' : 'New here?';
  document.getElementById('switch').textContent = reg ? 'Sign in' : 'Create an account';
  document.getElementById('password').autocomplete = reg ? 'new-password' : 'current-password';
  errorEl.hidden = true;
}
document.getElementById('switch').addEventListener('click', () => setMode(mode === 'login' ? 'register' : 'login'));

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  errorEl.hidden = true;
  const btn = document.getElementById('submit');
  btn.disabled = true;
  const body = { email: form.email.value, password: form.password.value };
  if (mode === 'register') { body.firstName = form.firstName.value; body.lastName = form.lastName.value; }
  try {
    const session = await api(`/auth/${mode}`, { method: 'POST', body, auth: false });
    await saveSession(session);
    location.replace(safeNext);
  } catch (err) {
    errorEl.textContent = err.details?.[0] ? `${err.details[0].field}: ${err.details[0].message}` : err.message;
    errorEl.hidden = false;
    btn.disabled = false;
  }
});
setMode('login');
