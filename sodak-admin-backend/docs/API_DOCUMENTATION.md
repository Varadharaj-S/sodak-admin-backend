# API Documentation

**Base URL:** `http://localhost:8080/api/v1`

## Authentication

### POST /auth/login
Login with email and password. Rate limited: 15 requests/minute per IP.

**Body:** `{ "email": "string", "password": "string" }`
**Response 200:** `{ "accessToken", "refreshToken", "tokenType": "Bearer", "expiresInSeconds", "roles": [] }`
**Errors:** 401 (invalid credentials), 403 (pending/disabled account), 429 (rate limited)

### POST /auth/refresh
Rotate a refresh token. The old token is revoked and a new pair is issued.
If a revoked token is presented (reuse detection), the entire token family is revoked.
Rate limited: 20 requests/minute per IP.

**Body:** `{ "refreshToken": "string" }`
**Response 200:** Same as login
**Errors:** 401 (invalid/expired/reused token)

### POST /auth/logout
Revoke a single refresh token. Requires authentication.

**Body:** `{ "refreshToken": "string" }`
**Response:** 204 No Content

### POST /auth/logout-all
Revoke all active refresh tokens for the authenticated user.

**Response 200:** `{ "revokedCount": number }`

### GET /auth/me
Return the authenticated user's profile.

**Response 200:** `{ "id", "email", "roles": [] }`

---

## Super Admin Routes

All routes require `SUPERADMIN` role. Prefix: `/superadmin`

### Admin Management

| Method | Path | Description |
|--------|------|-------------|
| POST | /admins | Create a new admin account |
| POST | /admins/:userId | Promote existing user to ADMIN |
| DELETE | /admins/:userId | Revoke ADMIN role |
| GET | /admins | List all admins (paginated) |
| GET | /admins/:adminId/regions | List regions assigned to an admin |
| GET | /admins/:adminId/users | List students managed by an admin |

### Author Management

| Method | Path | Description |
|--------|------|-------------|
| POST | /authors/:userId | Assign AUTHOR role |
| DELETE | /authors/:userId | Revoke AUTHOR role |
| GET | /authors | List all authors (paginated) |
| GET | /authors/:authorId/problems | List problems authored |
| GET | /authors/:authorId/tracks | List tracks authored |

### Region Management

| Method | Path | Description |
|--------|------|-------------|
| POST | /regions | Create a region |
| GET | /regions | List all regions |
| GET | /regions/:regionId | Get region details |
| PATCH | /regions/:regionId | Update region name/status |
| PUT | /regions/:regionId/admin/:adminId | Assign admin to region |
| DELETE | /regions/:regionId/admin | Unassign admin from region |
| POST | /regions/:regionId/sync | Resync cohort assignments |
| PUT | /regions/:regionId/cities/:cityId | Map city to region |
| DELETE | /regions/:regionId/cities/:cityId | Unmap city from region |
| PUT | /users/:userId/region | Move student to region |

### Reports & Audit

| Method | Path | Description |
|--------|------|-------------|
| GET | /colleges/:collegeId/performance/export | Download college performance Excel |
| GET | /audit-logs | List audit logs (paginated, filterable) |

---

## Admin Routes

Require `ADMIN` or `SUPERADMIN` role. Prefix: `/admin`

Admins see only students in their assigned regions. Super admins see all students.

| Method | Path | Description |
|--------|------|-------------|
| GET | /regions | List regions the caller controls |
| GET | /users | List students (paginated, filterable) |
| GET | /users/pending | List pending students |
| POST | /users/:userId/approve | Approve a pending student |
| POST | /users/:userId/reject | Reject a pending student |
| POST | /users/:userId | Re-activate a disabled student |
| DELETE | /users/:userId | Disable a student |
| POST | /users/:userId/access/tracks/:trackId | Grant track access |
| DELETE | /users/:userId/access/tracks/:trackId | Revoke track access |
| POST | /users/:userId/access/problems/:problemId | Grant problem access |
| DELETE | /users/:userId/access/problems/:problemId | Revoke problem access |

### Query Parameters

| Parameter | Endpoints | Description |
|-----------|-----------|-------------|
| page | List endpoints | Page number (0-based, default 0) |
| size | List endpoints | Page size (1-100, default 20) |
| status | /users | Filter: ACTIVE, DISABLED, PENDING |
| q | /users | Search by email or name |
| regionId | /users | Filter by region |
| unassigned | /users | Super admin: show unassigned students |
| adminId | /users | Super admin: filter by admin |

---

## Health Check

### GET /actuator/health
Returns `{ "status": "UP" }` (200) or `{ "status": "DOWN" }` (503) based on DB connectivity.

## Common Headers

| Header | Description |
|--------|-------------|
| X-Request-Id | Correlation ID (auto-generated or forwarded from request) |
| Access-Control-Allow-Origin | Configurable via `CORS_ORIGIN` env var |
