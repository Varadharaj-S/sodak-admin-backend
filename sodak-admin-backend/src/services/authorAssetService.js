const { query } = require('../config/db');
const { pageOf } = require('../utils/http');

const SOURCES = {
  problems: {
    list: `SELECT problem_id, slug, title, difficulty, status, visibility FROM problems WHERE author_id = $1 ORDER BY problem_id DESC`,
    count: `SELECT COUNT(*) AS n FROM problems WHERE author_id = $1`,
  },
  tracks: {
    list: `SELECT track_id, track_name, status, visibility, published_at FROM tracks WHERE author_id = $1 ORDER BY track_id DESC`,
    count: `SELECT COUNT(*) AS n FROM tracks WHERE author_id = $1`,
  },
};

async function listAuthored(kind, authorId, { page, size, offset }) {
  const s = SOURCES[kind];
  const total = (await query(s.count, [authorId])).rows[0].n;
  const { rows } = await query(`${s.list} LIMIT $2 OFFSET $3`, [authorId, size, offset]);
  return pageOf(rows, page, size, total);
}

module.exports = { listAuthored };
