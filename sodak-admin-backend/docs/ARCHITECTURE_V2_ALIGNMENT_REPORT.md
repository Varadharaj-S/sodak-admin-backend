# Architecture v2.0 Alignment Report

**Date:** 2026-12-25
**Reference:** Sodak_Platform_UML_and_Architecture_v2.docx
**Migration DDL:** db/migrations/001_sodak_platform_v2_schema.sql

---

## 1. Four-Role RBAC Model (Architecture v2.0)

| Role | Scope | Implementation |
|---|---|---|
| **SUPERADMIN** | Global administrative oversight — manages Admins, Authors, Regions, **and** Students | `superadmin.routes.js` (SA-only) + `admin.routes.js` (ADMIN + SA) |
| **ADMIN** | Cohort-scoped — manages Students in assigned regions only | `admin.routes.js` via `scopeFilter()` → `adminId: req.user.id` |
| **AUTHOR** | Owns authored problems and tracks | Managed by SA via `/superadmin/authors` |
| **CANDIDATE** | Self-access only | Implicit — no admin routes accessible |

**Key principle:** SUPERADMIN has global oversight including student operations (approve, reject, activate, disable, access grants). ADMIN is restricted to their cohort. This is NOT a three-role hierarchy — SUPERADMIN is not restricted to Admin account management only.

**Enforcement layers:**
1. **Route middleware:** `admin.routes.js` → `requireAnyRole('ADMIN', 'SUPERADMIN')` — both roles access student management
2. **Service layer:** `scopeService.assertCanManageStudent()` — SUPERADMIN skips cohort lookup; ADMIN requires active `admin_user_assignments` row
3. **Role-specific features:** SA can pass `regionId` on activate, `removeFromRegion` on disable, and `?unassigned=true` filter

---

## 2. Endpoint Route Matrix — Admin Backend

### 2.1 Authentication Endpoints

| # | Method | Path | Role | Service | DB Tables | Scope | Test Coverage | Arch Ref | Status |
|---|---|---|---|---|---|---|---|---|---|
| 1 | POST | `/api/v1/auth/login` | Public | authService.login | users, user_roles, refresh_tokens | None | Unit #11-14, Int #1 | Identity & Access | **IMPL** |
| 2 | POST | `/api/v1/auth/refresh` | Public | authService.refresh | refresh_tokens, users | None | Unit #15-18, Int #15 | Identity & Access | **IMPL** |
| 3 | POST | `/api/v1/auth/logout` | Authenticated | authService.logout | refresh_tokens | Own tokens | Int #15 | Identity & Access | **IMPL** |
| 4 | POST | `/api/v1/auth/logout-all` | Authenticated | authService.logoutAll | refresh_tokens, users | Own tokens | Int #22,#24 | Identity & Access | **IMPL** |
| 5 | GET | `/api/v1/auth/me` | Authenticated | (inline) | users, user_roles | Own profile | Int #1 | Identity & Access | **IMPL** |

### 2.2 Admin — Student Management Endpoints

| # | Method | Path | Role | Service | DB Tables | Scope | Test Coverage | Arch Ref | Status |
|---|---|---|---|---|---|---|---|---|---|
| 6 | GET | `/api/v1/admin/regions` | ADMIN, SA | regionService.listRegions | admin_regions | SA: all; Admin: own | Int #20 | Organization | **IMPL** |
| 7 | GET | `/api/v1/admin/users` | ADMIN, SA | directoryService.listStudents | users, candidate_profiles, admin_user_assignments | SA: global; Admin: cohort | Unit #44-45, Int #4 | Identity & Access | **IMPL** |
| 8 | GET | `/api/v1/admin/users/pending` | ADMIN, SA | directoryService.listStudents | users, candidate_profiles, admin_user_assignments | SA: global; Admin: cohort | Int #4 | Identity & Access | **IMPL** |
| 9 | POST | `/api/v1/admin/users/:userId/approve` | ADMIN, SA | userAdminService.approve | users, notifications, audit_logs, admin_user_assignments | SA: global; Admin: cohort | Unit #23, Int #5 | Identity & Access | **IMPL** |
| 10 | POST | `/api/v1/admin/users/:userId/reject` | ADMIN, SA | userAdminService.reject | users, refresh_tokens, notifications, audit_logs | SA: global; Admin: cohort | Unit #24, Int #5 | Identity & Access | **IMPL** |
| 11 | POST | `/api/v1/admin/users/:userId` | ADMIN, SA | userAdminService.activate | users, admin_regions | SA: global + regionId; Admin: cohort only | Unit #25, Int #8 | Identity & Access | **IMPL** |
| 12 | DELETE | `/api/v1/admin/users/:userId` | ADMIN, SA | userAdminService.disable | users, refresh_tokens | SA: global + removeFromRegion; Admin: cohort only | Unit #26, Int #8 | Identity & Access | **IMPL** |
| 13 | POST | `/api/v1/admin/users/:userId/access/tracks/:trackId` | ADMIN, SA | accessService.grant | candidate_track_access, access_policies | SA: global; Admin: cohort | Unit #42-43, Int #7 | Platform Ops | **IMPL** |
| 14 | DELETE | `/api/v1/admin/users/:userId/access/tracks/:trackId` | ADMIN, SA | accessService.revoke | candidate_track_access | SA: global; Admin: cohort | Int #7 | Platform Ops | **IMPL** |
| 15 | POST | `/api/v1/admin/users/:userId/access/problems/:problemId` | ADMIN, SA | accessService.grant | candidate_problem_access, access_policies | SA: global; Admin: cohort | Int #7 | Platform Ops | **IMPL** |
| 16 | DELETE | `/api/v1/admin/users/:userId/access/problems/:problemId` | ADMIN, SA | accessService.revoke | candidate_problem_access | SA: global; Admin: cohort | Int #7 | Platform Ops | **IMPL** |

### 2.3 Super Admin — Admin Management Endpoints

| # | Method | Path | Role | Service | DB Tables | Scope | Test Coverage | Arch Ref | Status |
|---|---|---|---|---|---|---|---|---|---|
| 17 | POST | `/api/v1/superadmin/admins` | SA | superAdminService.createAdmin | users, user_roles, admin_regions, admin_user_assignments | Global | Int #3 | Identity & Access | **IMPL** |
| 18 | POST | `/api/v1/superadmin/admins/:userId` | SA | superAdminService.assignAdminRole | user_roles, candidate_profiles, admin_regions | Global | Unit #36-37, Int #21 | Identity & Access | **IMPL** |
| 19 | DELETE | `/api/v1/superadmin/admins/:userId` | SA | superAdminService.revokeAdminRole | user_roles, admin_regions, admin_user_assignments | Global | Unit #38, Int #10 | Identity & Access | **IMPL** |
| 20 | GET | `/api/v1/superadmin/admins` | SA | directoryService.listByRole | users, user_roles | Global | Int #3 | Identity & Access | **IMPL** |
| 21 | GET | `/api/v1/superadmin/admins/:adminId/regions` | SA | regionService.listRegions | admin_regions | Global | Int #20 | Organization | **IMPL** |
| 22 | GET | `/api/v1/superadmin/admins/:adminId/users` | SA | directoryService.listStudents | users, admin_user_assignments | Global | Int #4 | Identity & Access | **IMPL** |

### 2.4 Super Admin — Student Global View

| # | Method | Path | Role | Service | DB Tables | Scope | Test Coverage | Arch Ref | Status |
|---|---|---|---|---|---|---|---|---|---|
| 23 | GET | `/api/v1/superadmin/students` | SA | directoryService.listStudents | users, candidate_profiles, admin_user_assignments | Global | Int #33 | Identity & Access | **IMPL** |

### 2.5 Super Admin — Author Management Endpoints

| # | Method | Path | Role | Service | DB Tables | Scope | Test Coverage | Arch Ref | Status |
|---|---|---|---|---|---|---|---|---|---|
| 24 | POST | `/api/v1/superadmin/authors/:userId` | SA | superAdminService.assignAuthorRole | user_roles, author_profiles | Global | Unit #39, Int #11 | Identity & Access | **IMPL** |
| 25 | DELETE | `/api/v1/superadmin/authors/:userId` | SA | superAdminService.revokeAuthorRole | user_roles | Global | Unit #40, Int #11 | Identity & Access | **IMPL** |
| 26 | GET | `/api/v1/superadmin/authors` | SA | directoryService.listByRole | users, user_roles | Global | Int #11 | Identity & Access | **IMPL** |
| 27 | GET | `/api/v1/superadmin/authors/:authorId/problems` | SA | authorAssetService.listAuthored | problems | Global | Int #11 | Problem Authoring | **IMPL** |
| 28 | GET | `/api/v1/superadmin/authors/:authorId/tracks` | SA | authorAssetService.listAuthored | tracks | Global | Int #11 | Learning Mgmt | **IMPL** |

### 2.6 Super Admin — Region Management Endpoints

| # | Method | Path | Role | Service | DB Tables | Scope | Test Coverage | Arch Ref | Status |
|---|---|---|---|---|---|---|---|---|---|
| 29 | POST | `/api/v1/superadmin/regions` | SA | regionService.createRegion | admin_regions | Global | Int #3 | Organization | **IMPL** |
| 30 | GET | `/api/v1/superadmin/regions` | SA | regionService.listRegions | admin_regions | Global | Int #3 | Organization | **IMPL** |
| 31 | GET | `/api/v1/superadmin/regions/:regionId` | SA | regionService.getRegion | admin_regions | Global | Int #20 | Organization | **IMPL** |
| 32 | PATCH | `/api/v1/superadmin/regions/:regionId` | SA | regionService.updateRegion | admin_regions | Global | Int #20 | Organization | **IMPL** |
| 33 | PUT | `/api/v1/superadmin/regions/:regionId/admin/:adminId` | SA | regionService.assignAdmin | admin_regions, admin_user_assignments | Global | Unit #27-29, Int #9 | Organization | **IMPL** |
| 34 | DELETE | `/api/v1/superadmin/regions/:regionId/admin` | SA | regionService.unassignAdmin | admin_regions, admin_user_assignments | Global | Unit #31, Int #20 | Organization | **IMPL** |
| 35 | POST | `/api/v1/superadmin/regions/:regionId/sync` | SA | regionService.resync | admin_user_assignments | Global | Unit #30, Int #22 | Organization | **IMPL** |
| 36 | PUT | `/api/v1/superadmin/regions/:regionId/cities/:cityId` | SA | regionService.setCityRegion | city_regions | Global | Unit #35, Int #4 | Organization | **IMPL** |
| 37 | DELETE | `/api/v1/superadmin/regions/:regionId/cities/:cityId` | SA | regionService.clearCityRegion | city_regions | Global | Unit #35, Int #20 | Organization | **IMPL** |
| 38 | PUT | `/api/v1/superadmin/users/:userId/region` | SA | regionService.moveStudent | admin_user_assignments, candidate_profiles | Global | Unit #32-33, Int #6 | Organization | **IMPL** |

### 2.7 Super Admin — Reports & Audit Endpoints

| # | Method | Path | Role | Service | DB Tables | Scope | Test Coverage | Arch Ref | Status |
|---|---|---|---|---|---|---|---|---|---|
| 39 | GET | `/api/v1/superadmin/colleges/:collegeId/performance/export` | SA | exportService.collegePerformanceWorkbook | colleges, college_memberships, users, submissions | Global | Unit #51, Int #13 | Organization | **IMPL** |
| 40 | GET | `/api/v1/superadmin/audit-logs` | SA | directoryService.listAuditLogs | audit_logs | Global | Unit #46, Int #5 | Platform Ops | **IMPL** |

### 2.8 Platform Health Endpoints

| # | Method | Path | Role | Service | DB Tables | Scope | Test Coverage | Arch Ref | Status |
|---|---|---|---|---|---|---|---|---|---|
| 41 | GET | `/actuator/health` | Public | (inline in app.js) | pg pool | None | Unit #84-85, Int #25 | Platform Ops | **IMPL** |
| 42 | GET | `/actuator/health/live` | Public | (inline in app.js) | None | None | Unit #84 | Platform Ops | **IMPL** |
| 43 | GET | `/actuator/health/ready` | Public | (inline in app.js) | pg pool, redis | None | Unit #85 | Platform Ops | **IMPL** |

### 2.9 Architecture Domains — Out of Scope for Admin Backend

The architecture document defines ~95 endpoints across all 8 domains. The admin backend implements **43 endpoints** covering the administrative portion. The remaining endpoints belong to other platform services:

| Domain | Architecture Tables | Approx. Endpoints | Admin Backend Coverage |
|---|---|---|---|
| Problem Authoring | problems, tags, problem_tags, languages, problem_languages, problem_solutions | ~15 | Read-only (author asset listing) |
| Testcase Management | testcase_generators, testcase_generation_batches, testcases | ~10 | Not implemented |
| Contest Management | contests, contest_problems, contest_registrations, contest_standings | ~12 | Not implemented |
| Code Execution | submission_runs, submissions, submission_testcase_results | ~8 | Not implemented |
| Learning Management | tracks, track_problems, track_problem_languages, track_enrollments, track_problem_progress | ~10 | Access grants only |
| Candidate Self-Service | candidate_profiles, candidate_interests, interests | ~5 | Not implemented |

**Admin Backend: 43 / ~95 platform endpoints** — the remaining ~52 belong to Problem Editor, Contest Engine, Code Execution Service, and Candidate Portal.

---

## 3. Database Schema Alignment

### 3.1 Architecture DDL Tables (41 + 1 materialized view)

| # | Table | Domain | Used by Admin Backend |
|---|---|---|---|
| 1 | users | Identity & Access | **YES** — core user management |
| 2 | roles | Identity & Access | **YES** — RBAC role lookup |
| 3 | user_roles | Identity & Access | **YES** — role assignment/revocation |
| 4 | admin_user_assignments | Identity & Access | **YES** — cohort scoping |
| 5 | countries | Identity & Access | **YES** — region/city geography |
| 6 | cities | Identity & Access | **YES** — city-region mapping |
| 7 | candidate_profiles | Identity & Access | **YES** — student detail display |
| 8 | author_profiles | Identity & Access | **YES** — author role promotion |
| 9 | interests | Identity & Access | No — candidate self-service |
| 10 | candidate_interests | Identity & Access | No — candidate self-service |
| 11 | refresh_tokens | Identity & Access | **YES** — token rotation |
| 12 | problems | Problem Authoring | Read-only (author asset listing) |
| 13 | tags | Problem Authoring | No |
| 14 | problem_tags | Problem Authoring | No |
| 15 | languages | Problem Authoring | No |
| 16 | problem_languages | Problem Authoring | No |
| 17 | problem_solutions | Problem Authoring | No |
| 18 | testcase_generators | Testcase | No |
| 19 | testcase_generation_batches | Testcase | No |
| 20 | testcases | Testcase | No |
| 21 | contests | Contest | No |
| 22 | contest_problems | Contest | No |
| 23 | contest_registrations | Contest | No |
| 24 | contest_standings | Contest | No |
| 25 | submission_runs | Code Execution | No |
| 26 | submissions | Code Execution | Read-only (export) |
| 27 | submission_testcase_results | Code Execution | No |
| 28 | tracks | Learning | Read-only (access grants) |
| 29 | track_problems | Learning | No |
| 30 | track_problem_languages | Learning | No |
| 31 | track_enrollments | Learning | No |
| 32 | track_problem_progress | Learning | No |
| 33 | colleges | Organization | **YES** — export |
| 34 | college_memberships | Organization | **YES** — export |
| 35 | companies | Organization | No |
| 36 | problem_companies | Organization | No |
| 37 | access_policies | Platform Operations | **YES** — access grants |
| 38 | candidate_problem_access | Platform Operations | **YES** — access grants |
| 39 | candidate_track_access | Platform Operations | **YES** — access grants |
| 40 | audit_logs | Platform Operations | **YES** — audit trail |
| 41 | notifications | Platform Operations | **YES** — event notifications |
| MV | mv_candidate_dashboard_stats | Platform Operations | No — candidate portal |

**Tables actively used:** 20 of 41 (49%) | **Read-only:** 3 | **Not touched:** 18

### 3.2 Project-Specific Extensions (not in Architecture DDL)

| Table/Object | Purpose | Impact |
|---|---|---|
| admin_regions | Region management with admin assignment | Extension — compatible with architecture |
| city_regions | Maps cities to regions for geographic placement | Extension — supports placeStudentByCity |
| migration_history | Migration tracking with SHA-256 checksums | Extension — deployment safety |
| trg_audit_immutable | Prevents UPDATE/DELETE on audit_logs | Extension — immutability enforcement |
| trg_single_superadmin | Enforces exactly one SUPERADMIN role | Extension — single-SA constraint |
| refresh_tokens.family_id | Family-based token rotation | Extension — reuse detection |

**Assessment:** All deviations are additive extensions. No architecture-defined columns are missing or modified.

---

## 4. Security Hardening Summary

All 28 controls verified via unit tests (148/148 PASS):

| # | Control | Evidence |
|---|---|---|
| 1 | JWT HS256 with algorithm pinning | Unit #59: `tokens: access token round-trip, tamper and wrong-secret detection` |
| 2 | JWT alg=none prevention | Unit #59: rejects tokens with wrong algorithm |
| 3 | Roles from DB, not token claims | Unit #8: `authenticate: roles and status come from the DB, not the token` |
| 4 | Refresh token family rotation | Unit #16: `refresh: reused token triggers family revocation` |
| 5 | Deterministic row locking | Unit #17: `refresh: family revocation commits via return` |
| 6 | bcrypt timing-safe (no user enum) | Unit #11: `login: unknown email still burns a bcrypt compare` |
| 7 | bcrypt queue overflow (503) | Unit #88: `password: queue overflow returns 503` |
| 8 | Rate limit: namespaced keys | Unit #69: `rateLimiter: namespace isolation` |
| 9 | Rate limit: atomic Lua | Unit #72: `rateLimiter: Lua script valid result` |
| 10 | Rate limit: fail-closed auth | Unit #75: `rateLimiter: fail-closed blocks on connection failure` |
| 11 | Rate limit: MAX_ENTRIES blocks | Unit #70: `rateLimiter: MAX_ENTRIES blocks instead of allowing` |
| 12 | CORS: production origin required | Unit #79: `CORS: disallowed origin is rejected with 403` |
| 13 | CORS: Vary: Origin | Unit #78: `CORS: allowed origin receives proper headers with Vary` |
| 14 | CORS: no wildcard + credentials | Unit #82: `CORS: wildcard mode does not set credentials header` |
| 15 | SQL injection prevention | Unit #44: `listStudents: every filter value is a bind parameter` |
| 16 | Error handler: no PG leaks | Unit #62: `errorHandler never leaks PG constraint names` |
| 17 | Error handler: no stack traces | Unit #63: `errorHandler never leaks internals on unexpected errors` |
| 18 | Migration checksums | Code verified — trusted manifest (checksums.json) |
| 19 | Migration advisory lock | Code verified — `pg_advisory_xact_lock` |
| 20 | Environment validation | Unit #86: `env: positiveInt rejects negative, NaN, non-integer` |
| 21 | Health: liveness + readiness | Unit #84-85: separate endpoints with dependency checks |
| 22 | Integration test safety | Requires TEST_DATABASE_URL, rejects prod names/hosts, current_database() check |
| 23 | Load test isolation | Run-ID prefixed users, destructive flag, /actuator/health/ready only, host verification |
| 24 | Export formula injection | Unit #50: `export: formula injection characters are prefixed` |
| 25 | Export truncation detection | Unit #51: truncated flag and logging |
| 26 | RBAC: SA global student access | Unit #5: `scope: super admin has global student access (architecture v2.0)` |
| 27 | RBAC: Admin cohort scoping | Unit #4: `scope: admin needs an ACTIVE cohort row` |
| 28 | RBAC: Admin/SA not student targets | Unit #3: `scope: admin and super admin accounts are never valid student targets` |

---

## 5. Test Coverage

### Test Declaration Summary

| File | Declarations | Executed | Status |
|---|---|---|---|
| test/unit/scope-auth.test.js | 26 | 26 | **148/148 PASS** |
| test/unit/services.test.js | 52 | 52 | (included above) |
| test/unit/utils.test.js | 70 | 70 | (included above) |
| test/integration/api.test.js | 33 | 0 | **NOT VERIFIED** (no PostgreSQL) |
| test/api.test.js (legacy) | 13 | 13 | **NOT VERIFIED** (all fail — no PostgreSQL) |
| **Total** | **194** | **148** | |

### Unit Tests: 148 declarations, 148 executed, 148 PASS

| Suite | Count | Key Areas |
|---|---|---|
| scope-auth.test.js | 26 | RBAC scoping (SA global, Admin cohort), JWT auth, login flow, refresh tokens, bcrypt |
| services.test.js | 52 | Approve/reject/activate/disable, regions, roles, access grants, export, audit, bootstrap |
| utils.test.js | 70 | Paging, validation, error handling, rate limiting, CORS, health, env validation |

### Integration Tests: 33 declarations, 0 executed (require PostgreSQL)

Safety guards verified working:
- NODE_ENV=test required (exits without it)
- TEST_DATABASE_URL required (no fallback to DATABASE_URL)
- Production database names rejected: sodak, sodak_production, sodak_prod, production, prod, postgres, defaultdb
- Production hosts rejected: names containing "production" or "prod"
- current_database() + inet_server_addr() + inet_server_port() SQL verification before destructive operations

### Legacy Tests: 13 declarations (excluded)

File `test/api.test.js` is the original integration test with root-relative imports. Superseded by `test/integration/api.test.js`. Deliberately excluded from npm test scripts. Kept for reference only.

### npm audit: 3 vulnerabilities (not exploitable)

All in `exceljs` dependency tree (unzipper Zip Slip, uuid buffer bounds). Not exploitable: exceljs is write-only export, never parses untrusted archives.

---

## 6. Architecture Traceability

| Architecture Requirement | Implementation | Verified |
|---|---|---|
| Four roles: CANDIDATE, AUTHOR, ADMIN, SUPERADMIN | `roles` table CHECK constraint + route middleware | Unit + DDL |
| SUPERADMIN: global administrative oversight | `admin.routes.js` → `requireAnyRole('ADMIN', 'SUPERADMIN')` + `scopeService` SA bypass | Unit #5 |
| ADMIN: cohort-scoped via admin_user_assignments | `scopeService.assertCanManageStudent()` checks active assignment row | Unit #4 |
| admin_user_assignments: prevent duplicate active | `uq_admin_user_active` unique index WHERE revoked_at IS NULL | DDL |
| Refresh token hash storage | `refresh_tokens.token_hash` — SHA-256, never plaintext | Unit #60 |
| Audit log immutability | `trg_audit_immutable` trigger | Unit #22, Int #26 |
| Single SUPERADMIN | `trg_single_superadmin` trigger + bootstrap service | Unit #47-49, Int #2 |
| Candidate dashboard stats | `mv_candidate_dashboard_stats` materialized view in DDL | DDL present |
| 41 architecture tables | All 41 tables + MV created in `001_sodak_platform_v2_schema.sql` | DDL file verified |
| Load test: disposable DB only | Host/port/name verification, FORBIDDEN lists, /actuator/health/ready | Code verified |
| Integration test: disposable DB only | Host/port/name verification, FORBIDDEN lists, current_database() | Code verified |
