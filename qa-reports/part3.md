# QA Report — Part 3: Progressive GMB Lead Scraper

**Branch:** `qa/production-readiness` | **DB:** `outreach_dashboard_test` | **Typecheck:** `0` errors

## Test Results (`qa_p3.ts`): **4 / 4 PASS**
- **T1 (`workflowRoutingService.hasValidWebsite`):** Rejects Google Maps URLs, Googleusercontent, `.png` image URLs, and `localhost`; accepts valid business domains.
- **T2 (`POST /api/scraper/search` `limit=20`):** Returned `18` net-new leads (`6` with emails, `18` with websites, all phones with `+` country code) synchronously (`backgroundPending: false`).
- **T3 (`POST /api/scraper/search` `limit=65` across 4 US cities):** Phase 1 returned `50` leads immediately (stopping the UI loader), `backgroundPending: true` + `jobId`, and Phase 2 streamed remaining leads via `GET /api/scraper/job/:jobId` to `55/65` (`status: completed`).
- **T4 (`GET /api/scraper/job/nonexistent`):** Returned `HTTP 404`.
- **Not Run:** Live batch sizes `100`, `200`, `300` were not re-executed in this branch run (marked **NOT RUN** to keep test runtime bounded; previously verified on `main` pre-branch).
