// Specification pattern: composable, parameterised filters for the problem catalog.
// $1 is always the viewer's user id (0 for anonymous).
export class ProblemSpec {
  constructor(viewerId = 0) {
    this.params = [viewerId];
    this.clauses = [
      `p.status = 'PUBLISHED'`,
      `(p.visibility = 'PUBLIC' OR (p.visibility = 'RESTRICTED' AND EXISTS (
          SELECT 1 FROM candidate_problem_access a
           WHERE a.problem_id = p.problem_id AND a.candidate_id = $1 AND a.is_active = TRUE)))`,
    ];
  }

  #add(sql, value) {
    this.params.push(value);
    this.clauses.push(sql.replace('?', `$${this.params.length}`));
    return this;
  }

  slug(s) { return s ? this.#add('p.slug = ?', s) : this; }
  difficulty(d) { return d ? this.#add('p.difficulty = ?', d) : this; }
  search(q) { return q ? this.#add('(p.title ILIKE ? )', `%${q}%`) : this; }
  tag(t) {
    return t ? this.#add(`EXISTS (SELECT 1 FROM problem_tags pt JOIN tags t ON t.tag_id = pt.tag_id
                                   WHERE pt.problem_id = p.problem_id AND LOWER(t.tag_name) = LOWER(?))`, t) : this;
  }
  company(slug) {
    return slug ? this.#add(`EXISTS (SELECT 1 FROM problem_companies pc JOIN companies c ON c.company_id = pc.company_id
                                      WHERE pc.problem_id = p.problem_id AND c.slug = ?)`, slug) : this;
  }

  toSql() { return { where: this.clauses.join(' AND '), params: this.params }; }
}
