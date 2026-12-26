const ExcelJS = require('exceljs');
const { query } = require('../config/db');
const ApiError = require('../utils/ApiError');
const env = require('../config/env');

const FORMULA_CHARS = new Set(['=', '+', '-', '@', '\t', '\r', '\n']);
function sanitizeCell(value) {
  if (typeof value !== 'string') return value;
  if (FORMULA_CHARS.has(value.charAt(0))) return `'${value}`;
  return value;
}

const EXPORT_MAX_ROWS = env.exportMaxRows;

/** College-level coding + contest performance workbook (GAP-08: colleges / college_memberships are Core). */
async function collegePerformanceWorkbook(collegeId) {
  const college = await query('SELECT college_id, college_name FROM colleges WHERE college_id = $1', [collegeId]);
  if (!college.rows[0]) throw ApiError.notFound('College not found');

  const { rows } = await query(
    `SELECT u.user_id, u.email, cp.first_name, cp.last_name, cm.status AS membership_status,
            COALESCE(s.total_submissions, 0) AS total_submissions,
            COALESCE(s.solved_problems, 0)   AS solved_problems,
            COALESCE(c.contests_played, 0)   AS contests_played,
            COALESCE(c.total_score, 0)       AS contest_score
       FROM college_memberships cm
       JOIN users u ON u.user_id = cm.user_id
       LEFT JOIN candidate_profiles cp ON cp.user_id = u.user_id
       LEFT JOIN (SELECT candidate_id, COUNT(*) AS total_submissions,
                         COUNT(DISTINCT problem_id) FILTER (WHERE verdict = 'ACCEPTED') AS solved_problems
                    FROM submissions GROUP BY candidate_id) s ON s.candidate_id = u.user_id
       LEFT JOIN (SELECT candidate_id, COUNT(*) AS contests_played, SUM(total_score) AS total_score
                    FROM contest_standings GROUP BY candidate_id) c ON c.candidate_id = u.user_id
      WHERE cm.college_id = $1 AND u.deleted_at IS NULL
      ORDER BY solved_problems DESC, contest_score DESC, u.user_id
      LIMIT $2`,
    [collegeId, EXPORT_MAX_ROWS]);

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Sodak Coding Platform';
  const ws = wb.addWorksheet('Performance');
  ws.columns = [
    { header: 'User ID', key: 'user_id', width: 10 },
    { header: 'First name', key: 'first_name', width: 18 },
    { header: 'Last name', key: 'last_name', width: 18 },
    { header: 'Email', key: 'email', width: 32 },
    { header: 'Membership', key: 'membership_status', width: 12 },
    { header: 'Submissions', key: 'total_submissions', width: 13 },
    { header: 'Problems solved', key: 'solved_problems', width: 16 },
    { header: 'Contests played', key: 'contests_played', width: 16 },
    { header: 'Contest score', key: 'contest_score', width: 14 },
  ];
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  rows.forEach((r) => {
    const safe = {};
    for (const [k, v] of Object.entries(r)) safe[k] = k === 'contest_score' ? Number(v) : sanitizeCell(v);
    ws.addRow(safe);
  });

  const truncated = rows.length >= EXPORT_MAX_ROWS;
  if (truncated) {
    console.warn(`[export] College ${collegeId} export truncated at ${EXPORT_MAX_ROWS} rows (EXPORT_MAX_ROWS limit)`);
  }

  return { workbook: wb, collegeName: college.rows[0].college_name, rowCount: rows.length, truncated };
}

module.exports = { collegePerformanceWorkbook, sanitizeCell };
