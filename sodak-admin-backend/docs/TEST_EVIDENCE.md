# Test Evidence — Final Gap Closure

## Unit Test Results

**69 tests, 69 passing, 0 failing**

### Test Files
- `test/unit/scope-auth.test.js` — 19 tests
- `test/unit/services.test.js` — 32 tests
- `test/unit/utils.test.js` — 18 tests

### Final Gap Closure Test Changes

| Test | File | Verifies |
|------|------|----------|
| `errorHandler never leaks PG constraint names, detail, table names or SQL` | utils.test.js | FIX 3 — PG UNIQUE/CHECK errors return generic messages only |
| `refresh: family revocation commits via return` | scope-auth.test.js | FIX 1 — Reuse path returns result (not throws) so withTx commits |
| `refresh: unknown token -> 401` | scope-auth.test.js | FIX 1 — Updated for single-transaction SELECT family_id flow |
| `refresh: reused token triggers family revocation` | scope-auth.test.js | FIX 1 — FOR UPDATE lock + full family revocation path |
| `refresh: a token whose owner was disabled meanwhile` | scope-auth.test.js | FIX 1 — Disabled user rejection within single transaction |
| Rate limiter tests (MemoryCounter) | utils.test.js | FIX 2 — Async `isAllowed()` API returning `{allowed, retryAfterMs}` |

### Phase 2 Tests (Still Passing)

| Test | File | Verifies |
|------|------|----------|
| `rateLimiter: retryAfterMs returns positive value when blocked` | utils.test.js | Retry-After header support |
| `requestId: validates incoming X-Request-Id format` | utils.test.js | Request ID validation regex |

### Pre-Existing Tests (Still Passing)

All pre-existing unit tests continue to pass, confirming no regressions:
- Scope and authorization checks (6 tests)
- Authentication middleware (4 tests)
- Login security (4 tests)
- Refresh-token rotation (4 tests)
- Password hashing concurrency limiter (1 test)
- Event bus and audit service (3 tests)
- User admin operations (8 tests)
- Region and admin management (8 tests)
- Access control grants (5 tests)
- Directory listing and filtering (3 tests)
- Bootstrap service (3 tests)
- Export formula injection protection (2 tests)
- HTTP utilities (7 tests)
- Error handler (5 tests)
- Rate limiter (2 tests)

## Integration Test Coverage

### Historical Note

`test/api.test.js` is an older copy of the integration test suite. It is deliberately excluded from `npm test` — only `test/unit/` runs in `npm test`. The integration suite at `test/integration/api.test.js` requires a running PostgreSQL instance with `TEST_DATABASE_URL` configured.

### Integration Tests (NOT VERIFIED — no database in environment)

The integration test suite covers:
- Authentication flow (login, refresh, logout)
- RBAC enforcement (role walls, super admin exclusivity)
- Region management (create, transfer, deactivate)
- Student lifecycle (approve, reject, disable, re-activate)
- Access grants and revocation
- Excel export generation
- Concurrent operation safety (race conditions)
- 5,000-student scale test
- JWT attack resistance
- Input validation and SQL injection prevention
- Request ID validation in real HTTP flow
- Session versioning (logout-all invalidates existing access tokens)
- Refresh-token family revocation persistence
- Audit log immutability (UPDATE/DELETE trigger)

## npm Audit

3 vulnerabilities found in transitive dependencies of `exceljs`:
- 2 high (unzipper zip-slip) — not exploitable (app only writes, never reads ZIP)
- 1 moderate (uuid buffer bounds) — not exploitable (no user-supplied buffers)

See [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md) for details.

## Docker Build

NOT VERIFIED — Docker is not available in the test environment. Manual validation required.

## Redis Integration

NOT VERIFIED — Redis is not available in the test environment. The `RedisCounter` class uses `ioredis` with atomic `MULTI/INCR/PTTL/EXEC` and falls back to `MemoryCounter` on connection failure. Manual validation required with a running Redis instance.
