const KEY = 'sodak.tokens';
const API = '/api/v1';

export const tokens = {
  get() { try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; } },
  set(t) { localStorage.setItem(KEY, JSON.stringify({ accessToken: t.accessToken, refreshToken: t.refreshToken })); },
  clear() { localStorage.removeItem(KEY); },
};

export class ApiError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details; }
}

let refreshing = null;
async function refreshTokens() {
  const t = tokens.get();
  if (!t?.refreshToken) return false;
  refreshing ??= fetch(`${API}/auth/refresh`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: t.refreshToken }),
  }).then(async (r) => {
    if (!r.ok) { tokens.clear(); return false; }
    tokens.set(await r.json());
    return true;
  }).finally(() => { refreshing = null; });
  return refreshing;
}

async function send(path, { method = 'GET', body, auth = true, headers: extra = {} } = {}) {
  const headers = { ...extra };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const t = auth ? tokens.get() : null;
  if (t?.accessToken) headers.Authorization = `Bearer ${t.accessToken}`;
  return fetch(API + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}

export async function api(path, opts = {}) {
  let res = await send(path, opts);
  if (res.status === 401 && tokens.get()) {
    const code = (await res.clone().json().catch(() => ({}))).error?.code;
    if (code === 'TOKEN_EXPIRED' || code === 'TOKEN_INVALID') {
      await refreshTokens();
      res = await send(path, opts); // retried with the new token, or anonymously if refresh failed
    }
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = data.error || {};
    throw new ApiError(res.status, e.code || 'ERROR', e.message || `Request failed (${res.status})`, e.details);
  }
  return data;
}

export async function saveSession(session) { tokens.set(session); }
export async function signOut() {
  const t = tokens.get();
  tokens.clear();
  if (t?.refreshToken) await fetch(`${API}/auth/logout`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: t.refreshToken }) }).catch(() => {});
}
