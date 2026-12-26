# Sodak Admin Backend (Node.js + Express + PostgreSQL)

Backend for the **Super Admin** and **Admin** roles of the Sodak Coding Platform, built from
`Sodak_Platform_UML_and_Architecture_v2.docx` (section 5.6, the RBAC matrix in section 7, and the v2.0 DDL).

## The structure

```
                 SUPER ADMIN  (exactly one)
                      |  creates / revokes / reassigns
        +-------------+-------------+
      ADMIN A       ADMIN B       ADMIN C        (as many as you want)
        |             |             |
    Region CHN    Region BLR    Region DEL       (a region has ONE active admin)
        |             |             |
     students      students      students        (candidate_profiles.region_id)
```

* **Strict role hierarchy.** SUPER ADMIN has **global administrative oversight** including global student
  operations (approve, reject, activate, disable, grant access) via `/api/v1/superadmin/*` routes. ADMIN
  manages **students in their assigned region only** via `/api/v1/admin/*` routes. Route middleware enforces
  separation: `requireAnyRole('SUPERADMIN')` on superadmin routes, `requireAnyRole('ADMIN')` on admin routes.
  `assertCanManageStudent` enforces regional scope for ADMIN; SUPERADMIN bypasses cohort check for global access.
* **Super admin is single.** Enforced three ways: no API can grant `SUPERADMIN`; it is created once by the
  bootstrap (`SUPERADMIN_EMAIL` / `SUPERADMIN_PASSWORD`); and a PostgreSQL trigger (`trg_single_superadmin`,
  migration 002) rejects a second one and rejects removing the role.
* **Super admin global student operations** are performed via `/api/v1/superadmin/*` routes. Super Admin
  can view, approve, reject, activate, disable students globally and manage regions and admin accounts.
* **Admins are many.** The super admin creates them (`POST /superadmin/admins`) or promotes an existing
  account (`POST /superadmin/admins/:userId`).
* **Each admin controls a region of students.** A region has at most one active admin (partial unique index
  `uq_admin_regions_region_active`). An admin may hold several regions. Students belong to a region through
  `candidate_profiles.region_id`. Cities map to regions (`cities.region_id`) so a new student is placed
  automatically from their city.
* `admin_user_assignments` (the document's cohort table, GAP-03) is kept equal to region membership by
  `regionService.syncRegion()`. Every permission check is then a single lookup in that table:
  an admin can act on a student only if there is an **active assignment row**; others get `404`.
* The token only proves identity. Roles and account status are re-read from the database on **every request**,
  so revoking an admin or disabling an account is immediate.

## Run it

```bash
docker compose up -d                 # PostgreSQL 16 (or use your own)
cp .env.example .env                 # edit JWT_SECRET and the super admin credentials
npm install
npm run migrate                      # applies db/migrations/*.sql
npm start                            # creates the super admin on first start, then listens on :8080
npm run test:unit                    # 148 unit tests, no database needed
npm test                             # unit + integration (integration needs TEST_DATABASE_URL, see below)
npm run test:coverage                # same, with a coverage table
```

Tests run the real app against a real database and **drop its `public` schema first**, so point them at a
throw-away database: `TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/sodak_test npm test`.

### Load test: 1000 users logging in

```bash
npm start                       # terminal 1
npm run loadtest                # terminal 2: seeds 1000 users, logs all in at once, prints latency, cleans up
node scripts/load-test-login.js --users=1000 --concurrency=50     # steadier load
```
Login speed is limited by CPU on purpose (bcrypt). Rule of thumb at `BCRYPT_ROUNDS=12`: about 5 logins/s per CPU core
(about 20 per core at `BCRYPT_ROUNDS=10`). Install the native `bcrypt` package (it is an optional dependency and is
installed by default) so hashing runs on worker threads and the server stays responsive during a burst.

See `docs/TEST-REPORT.md` for what is tested, the defects the tests found, and the remaining gaps.

## Migrations

| File | Content |
|---|---|
| `001_sodak_platform_v2_schema.sql` | The document's Appendix A DDL, 41 tables + `mv_candidate_dashboard_stats` (copied as is) |
| `002_roles_regions_superadmin_singleton.sql` | role + access-policy seed, single-super-admin trigger, `regions`, `admin_regions`, `region_id` columns |

## API (`/api/v1`, Bearer JWT)

Auth: `POST /auth/login` · `POST /auth/refresh` (rotating) · `POST /auth/logout` · `GET /auth/me`

### Super admin only (`/superadmin`)

| Endpoint | What it does |
|---|---|
| `POST /admins` | Create a new admin account `{email,password,regionIds?}` |
| `POST /admins/:userId` | Promote an ACTIVE user to ADMIN `{regionIds?}` |
| `DELETE /admins/:userId` | Revoke ADMIN, free their regions, close their cohort |
| `GET /admins` · `GET /admins/:adminId/regions` · `GET /admins/:adminId/users` | Inspect admins and their students |
| `POST /authors/:userId` · `DELETE /authors/:userId` · `GET /authors` | AUTHOR role management |
| `GET /authors/:authorId/problems` · `/tracks` | Author assets |
| `POST /regions` · `GET /regions` · `GET /regions/:id` · `PATCH /regions/:id` | Region CRUD `{code,name,status}` |
| `PUT /regions/:regionId/admin/:adminId` | Put an admin in charge of a region (transfers if already held) |
| `DELETE /regions/:regionId/admin` | Leave the region without an admin |
| `POST /regions/:regionId/sync` | Rebuild the region's cohort rows (repair tool) |
| `PUT/DELETE /regions/:regionId/cities/:cityId` | Map / unmap a city to a region |
| `PUT /users/:userId/region` | Move a student `{regionId}` (`null` = no region) |
| `GET /colleges/:collegeId/performance/export` | `.xlsx` college performance report |
| `GET /audit-logs?action=&targetType=&actorId=&targetId=` | Immutable audit trail |

### Admin and super admin (`/admin`) - an admin only ever sees their own region(s)

| Endpoint | What it does |
|---|---|
| `GET /regions` | Regions the caller controls |
| `GET /users?status=&q=&regionId=&includeDeleted=` | Students in scope (super admin: all, plus `adminId=` and `unassigned=true`) |
| `GET /users/pending` | PENDING registrations in scope |
| `POST /users/:userId/approve` | PENDING -> ACTIVE, stores `approved_by/at`, notifies the student |
| `POST /users/:userId/reject` `{reason}` | PENDING -> DISABLED, reason mandatory, tokens revoked |
| `POST /users/:userId` | Re-activate a DISABLED student (super admin may add `{regionId}`) |
| `DELETE /users/:userId` | Disable + revoke tokens (`?removeFromRegion=true` super admin only) |
| `POST/DELETE /users/:userId/access/tracks/:trackId` | Grant `{levelAccess,expiresAt}` / revoke (history kept) |
| `POST/DELETE /users/:userId/access/problems/:problemId` | Grant `{expiresAt}` / revoke (history kept) |

Not included (outside the admin/super admin scope): candidate registration, problems, contests, tracks, code
execution, and `POST /admin/companies/import` (Google Drive sheet import).

## Plugging in student registration

Your candidate registration code should, inside its transaction, right after inserting `candidate_profiles`, call

```js
await require('./src/services/regionService').placeStudentByCity(client, userId, cityId);
```

The student then lands in the region mapped to their city and shows up in that region admin's PENDING list.
Students with no mapped city appear in the super admin's queue: `GET /admin/users/pending?unassigned=true`.

## Layout

```
src/config      env + pg pool and transaction helper
src/middleware  JWT authentication, role gate, error mapping
src/services    business rules (regions, scope, approvals, access grants, audit, export)
src/routes      auth / superadmin / admin routers
db/migrations   SQL (001 = document DDL, 002 = roles, single super admin, regions)
test            integration tests
```
