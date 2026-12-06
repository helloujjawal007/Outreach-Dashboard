# QA Report — Part 1: Auth, Security & File Access

**Branch:** `qa/production-readiness`  
**Database:** `outreach_dashboard_test` (`NODE_ENV=test QA_MODE=true DATABASE_URL_TEST=postgresql://ujjawal@localhost:5432/outreach_dashboard_test`)  
**Typecheck Result:** `npm run typecheck` — **0 errors** (baseline: 0, post-Phase 0/Part 1: 0)

## Phase 0 Setup Summary
- Created git branch `qa/production-readiness` (leaving `main` untouched).
- Cloned schema into `outreach_dashboard_test` (29 tables) and ran `runMigrations()`; updated `server/src/config/db.ts` to use `DATABASE_URL_TEST` when `NODE_ENV=test` or `QA_MODE=true`.
- Added hard recipient allowlist guard (`['team.onlinedigitalsolution@gmail.com']`) in `server/src/adapters/emailAdapter.ts`, `server/src/adapters/whatsappAdapter.ts`, and `server/src/services/whatsappSessionService.ts` (WhatsApp defaults to mock in test/QA mode unless `QA_ALLOW_LIVE_WHATSAPP=true`).

## Part 1 Test Results (`qa_part1_full.ts`)
- **Passed:** 12 / 12
- **Failed:** 0

| # | Test Case | Status | Notes |
|---|---|---|---|
| T1 | Session token HMAC verification & ~12h expiry | PASS | `generateSessionToken` + `verifySessionToken` |
| T2 | Expired session token rejected | PASS | `exp < now` returns `false` |
| T3 | Revoked token rejected immediately | PASS | `revokeToken` + `isTokenRevoked` |
| T4 | Unauthenticated protected endpoint returns 401 | PASS | `requireAuth` with `AUTH_BYPASS=false` |
| T5 | Bearer & Cookie extraction work on GET | PASS | `Authorization: Bearer` & `ods_session` cookie |
| T6 | CSRF blocks disallowed Origin on cookie POST (403) & allows `http://localhost:5173` (200) | PASS | `middleware/auth.ts` CSRF policy |
| T7 | Scoped 60s PDF token: valid passes, wrong-file & expired rejected | PASS | `generateScopedPdfToken` + `verifyScopedPdfToken` |
| T8 | Scoped PDF token works via `?token=` and `Authorization: Bearer` | PASS | Verified on `/api/audit/download/:filename` |
| T9 | Path traversal (`%2e%2e%2f`, `../../etc/passwd`, `%252e%252e%252f`, `..%2f..%2f.env`) blocked | PASS | Never returns `200` |
| T10 | Login sets `HttpOnly` + `SameSite=Lax` + `Path=/` cookie & hides secrets | PASS | `Secure` is gated on `NODE_ENV === 'production'` (`server/src/routes/auth.ts:53`) |
| T11 | Brute-force login rate limiter triggers HTTP 429 after 5 failed attempts | PASS | `loginRateLimiter` (`server/src/routes/auth.ts:10-21`) |
| T12 | SQL injection in `/api/leads?search=` parameterized & no raw secrets in `/api/slots/status` | PASS | Parameterized `$1` queries; secrets masked |

## Bugs Found & Fixed
- **P1 Fixed (`server/src/routes/audit.ts:79-85`):** `/api/audit/download/:filename` previously checked `verifySessionToken(sessionToken)` for `Authorization: Bearer`, rejecting scoped PDF tokens passed in `Authorization: Bearer` even though `requireAuth` permitted them. Updated `hasSessionAuth` to accept `verifySessionToken(sessionToken) || verifyScopedPdfToken(rawFilename, sessionToken)`.

## Notes
- CORS policy in `server/src/index.ts:189-212` inspects `isOriginAllowed(origin)` with `credentials: true` and blocks disallowed browser origins with `Blocked by CORS policy`.
