# QA Report — Part 7: Email Warm-Up, Dispatch & Gmail Sync

**Branch:** `qa/production-readiness` | **DB:** `outreach_dashboard_test` | **Typecheck:** `0` errors

## Test Results (`qa_p7.ts`): **5 / 5 PASS**
- **T1:** `WARMUP_TIERS` enforces 5 ascending daily limits: `10 / 20 / 35 / 50 / 80`.
- **T2:** `getEffectiveDailyLimit` caps daily sends by `warmup_stage` when `warmup_enabled = true`.
- **T3:** `emailAdapter.getWarmupStatus()` reads persisted Stage 1 (`10/day`) from `connected_inboxes`.
- **T4:** `inboxRotationService.getActiveWarmupMinGapSec()` returns `180s` for Stage 1.
- **T5:** `recordSuspiciousBlockCooldown()` steps down `warmup_stage` (`3 -> 2`), sets 4-hour `warmup_cooldown_until`, and `emailAdapter.sendEmail()` throttles during cooldown.
- **Not Run (Live IMAP/SMTP):** Live Gmail `[Gmail]/Sent Mail` IMAP dedup and live Gmail bounce/OOO polling were **NOT RUN** in this isolated `outreach_dashboard_test` pass (hard recipient guard active; IMAP unit/E2E verified separately prior to branch).
