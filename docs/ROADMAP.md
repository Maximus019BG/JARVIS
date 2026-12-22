# Roadmap

Status and open items only, with no narratives. One row per track. Keep each Status cell short and
dated. Decisions go to [`decisions.md`](decisions.md), bugs to GitHub Issues.

## Tracks

| Track | Status | Next |
|---|---|---|
| TUI agent (`tui/`) | working — 904 tests green (2026-10-13) | — |
| Blueprints (tui + web editor) | working, versioned, synced (2026-10-09) | — |
| Vision: gestures + items | gestures and `/learn` `/find` working (2026-10-09) | — |
| Voice (dictate, wake word, speak) | working (2026-09-24) | — |
| Web app + API | working — 165 tests green (2026-10-13) | `/api/health` route → switch k8s probes from TCP to `httpGet` |
| Automations | canvas, runner, triggers, schedule, `jarvis work` worker exist (2026-10-13) | check against [`automations-rewrite-plan.md`](automations-rewrite-plan.md) |
| Mobile | approvals, sessions, talk screens exist; typecheck in CI (2026-10-14) | no tests |
| Pi hardware (projector, kiosk) | systemd units in `tui/assets/pi/` | — |
| Deploy (k8s) | base + dev/test/prod overlays, TLS, network policies (2026-10-09) | pin the prod image tag on release |

## Known gaps

| Gap | Since |
|---|---|
| `master` has no GitHub ruleset yet, so required checks aren't enforced ([runbook](runbooks/github-ruleset.md)) | 2026-10-14 |
| `better-auth` stays on 1.6: its open advisories (GHSA-965c-763c-88jm, GHSA-r4xp-prcw-77qf, GHSA-q84f-53jg-9ppm) need the Magic Link, OAuth Proxy or device authorization plugin, and we use none. Don't enable those before moving to 1.7, which needs an `account.issuer` column and a backfill of existing accounts first | 2026-12-22 |
