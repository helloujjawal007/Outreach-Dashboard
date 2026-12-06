# QA Report — Part 2: Lead Management CRUD & Import

**Branch:** `qa/production-readiness` | **DB:** `outreach_dashboard_test` | **Typecheck:** `0` errors

## Test Results (`qa_p2.ts`): **12 / 12 PASS**
- **Phone Country-Code Normalization (`ensurePhoneWithCountryCode`):** Verified `+1` (USA), `+44` (UK), `+91` (India), `+61` (Australia), `+49` (Germany), `+33` (France), and `00` IDD prefix normalization (`T1–T7`).
- **CSV Formula Injection (`sanitizeCsvFormula`):** Verified `=`, `+`, `-`, `@` prefix escaping (`T8`).
- **CRUD & Import Routes (`leadsRouter`):**
  - `POST /api/leads` creates lead and normalizes phone with country code (`T9`).
  - `GET /api/leads/:id` with invalid UUID returns `400 Bad Request` instead of PostgreSQL `500` (`T10`).
  - `POST /api/leads/import` skips duplicate emails (`T11`).
  - `DELETE /api/leads/:id` sets `deleted_at` soft-delete timestamp (`T12`).

## Bugs Found & Fixed
- **P1 Fixed (`server/src/routes/leads.ts:908-914`):** `GET /api/leads/:id` threw PostgreSQL `22P02` (`HTTP 500`) on invalid UUIDs. Added `UUID_REGEX` validation returning `400`.
- **P1 Fixed (`server/src/routes/leads.ts:987-992, 1530-1534`):** `POST /api/leads` and `POST /api/leads/import` stored raw local phone strings without country codes. Wired `ensurePhoneWithCountryCode` into both endpoints.
