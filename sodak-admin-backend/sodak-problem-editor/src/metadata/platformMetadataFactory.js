import { query } from '../config/db.js';

// Flyweight factory: immutable shared metadata is loaded once and shared by every request.
// Never put per-user data in here.
const languages = new Map();
const roles = new Map();

const toLanguage = (r) =>
  Object.freeze({
    languageId: r.language_id,
    name: r.language_name,
    version: r.version,
    judge0LanguageId: r.judge0_language_id,
    isActive: r.is_active,
  });

export const PlatformMetadataFactory = {
  async init() {
    languages.clear();
    roles.clear();
    const l = await query('SELECT * FROM languages ORDER BY language_id');
    l.rows.forEach((r) => languages.set(r.language_id, toLanguage(r)));
    const r = await query('SELECT role_name FROM roles');
    r.rows.forEach((row) => roles.set(row.role_name, Object.freeze({ roleName: row.role_name })));
  },
  getLanguage: (id) => languages.get(Number(id)),
  getRole: (name) => roles.get(name),
  activeLanguages: () => [...languages.values()].filter((l) => l.isActive),
};
