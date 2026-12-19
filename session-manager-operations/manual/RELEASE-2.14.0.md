# Field Manual 2.14.0 — 2026-12-19

Documents Session Manager v0.157.0 (was 2.13.0 / v0.156.0). Minor bump: two chapters revised.
Every chapter stays `free: true`. No figures added.

## Chapters changed since 2.13.0

- **good-habits** — new "Watch usage and cost" material in §7 (82b1b51d3): what spends usage
  (fresh context and output; cached re-reads are cheap), the History page **Where your tokens go**
  panel and its four findings, and cache-friendly habits. Checked against v0.157.0:
  `src/renderer/components/tabs/history/analytics/panels/TokenAttribution.tsx` (title, 7-day
  window), `src/main/lib/usage/tokenAttribution.cjs` (findings `startup-writes`, `cold-resumes`,
  `output-heavy`, `job-ttl`), `src/main/lib/claude/headlessPromptCache.cjs` (jobs use
  `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` and a trimmed skill/agent listing).
- **desktop-control** — supervised **drive** mode on Linux (985333069): platform table, who may
  start it, 900 s limit, approval dialog, stop keys. Checked against v0.157.0:
  `src/main/lib/desktop/desktopContract.cjs` (`DRIVE_MAX_SECONDS = 900`),
  `src/main/lib/desktop/desktopAdminRoutes.cjs` (owner present = `getSystemIdleState(60)`),
  `src/main/lib/desktop/__tests__/freefallRuntime.test.cjs` (60 s default / 120 s max countdown).

## Gaps

- The v0.157.0 model-trial study has no chapter; it is an internal measurement, not a reader surface.
