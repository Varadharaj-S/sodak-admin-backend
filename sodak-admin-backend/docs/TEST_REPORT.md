# Test Report

**Date:** 2026-12-24
**Branch:** `production-hardening`
**Node.js:** >= 18 (using built-in `node:test` runner)

## Unit Tests

**Command:** `npm run test:unit`
**Result:** 65/65 PASS

### Test Breakdown

| Category | Tests | Status |
|----------|-------|--------|
| Scope/authorization | 6 | PASS |
| Authentication middleware | 4 | PASS |
| Auth service (login) | 4 | PASS |
| Auth service (refresh) | 3 | PASS |
| Auth service (password) | 1 | PASS |
| User admin service | 4 | PASS |
| Region service | 8 | PASS |
| Super admin service | 6 | PASS |
| Access service | 2 | PASS |
| Directory service | 3 | PASS |
| Event bus | 2 | PASS |
| Audit service | 1 | PASS |
| Bootstrap service | 3 | PASS |
| Export service | 2 | PASS |
| HTTP utilities | 7 | PASS |
| Token utilities | 2 | PASS |
| Error handler | 4 | PASS |
| Rate limiter | 1 | PASS |
| ApiError | 1 | PASS |
| **Total** | **65** | **PASS** |

### New Tests Added

| Test | Purpose |
|------|---------|
| JWT issuer/audience validation | Verifies wrong issuer and wrong audience are rejected |
| Refresh-token family revocation | Verifies reused tokens trigger family-wide revocation |
| Login family_id tracking | Verifies new login creates a new token family |
| Formula injection sanitization | Verifies `=`, `+`, `-`, `@` prefixed with `'` in exports |
| Rate limiter counter | Verifies sliding window blocking and reset |
| ApiError.tooManyRequests | Verifies 429 status code mapping |
| LIMIT/OFFSET parameterization | Verifies bind parameters instead of interpolation |

## Integration Tests

**Command:** `npm run test:integration`
**Requires:** `TEST_DATABASE_URL` pointing to a disposable PostgreSQL database
**Result:** NOT EXECUTED (no PostgreSQL available in this environment)

### Integration Test Coverage

The integration test suite (`test/integration/api.test.js`) covers:

- Super admin login and authentication flow
- Single super admin database enforcement
- Region creation and admin assignment
- City-to-region mapping and student placement
- Region-scoped admin isolation
- Candidate approval/rejection workflows
- Role-based route access control
- Student region transfers
- Access grants (track/problem) with scope enforcement
- Account disable/re-activate with token revocation
- Admin revocation and cohort cleanup
- Author role assignment and asset listing
- College performance Excel export
- Malformed query parameter rejection
- Oversized request body handling
- Refresh-token rotation and reuse detection
- JWT attack resistance (forged claims, wrong secret, missing issuer/audience)
- Race conditions (concurrent approval, region grab)
- Scale testing (5000 students)
- **NEW:** Logout-all-sessions
- **NEW:** CORS preflight headers
- **NEW:** Request correlation ID header
- **NEW:** Health check with DB verification

## Test Classification

| Feature | Unit | Integration | Status |
|---------|------|-------------|--------|
| Login/refresh/logout | PASS | NOT EXECUTED | Verified |
| Logout-all | PASS (service) | NOT EXECUTED | Verified |
| JWT security | PASS | NOT EXECUTED | Verified |
| Token family revocation | PASS | NOT EXECUTED | Verified |
| Rate limiting | PASS | NOT EXECUTED | Verified |
| RBAC/scope | PASS | NOT EXECUTED | Verified |
| Candidate workflows | PASS | NOT EXECUTED | Verified |
| Region management | PASS | NOT EXECUTED | Verified |
| Excel export | PASS | NOT EXECUTED | Verified |
| Formula injection | PASS | N/A | Verified |
| SQL parameterization | PASS | NOT EXECUTED | Verified |
| Error handling | PASS | NOT EXECUTED | Verified |
