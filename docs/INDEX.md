# Docs index (start here)

One page that routes you to the right doc. Read this and `AGENTS.md`, then open **only** what your task needs. The old "read everything" list was about 239 KB (~61k tokens); this page is about 4 KB.

## Start here

- **New engineer or agent, any task:** `AGENTS.md` (rules) -> this page -> `STATUS.md` (what is built, 8 KB) -> the area doc for your task (table below, 2-10 KB each).
- **Touching UI:** also `PWA_UI_Rules.md` (13 KB). Mandatory before any screen or component change.
- **Working a story:** also its section in `STORIES.md` (search `### S<id>`; read Owns and Tests first), not the whole file.
- **Need to know why something is the way it is:** search `DECISIONS.md` for the story id or area keyword (`grep -n "^## " docs/DECISIONS.md`). Do not read it end to end.
- **Planning or triage:** `CHECKPOINT.md` (open work, human-owned launch tasks), then `FOLLOWUPS.md`.
- **Business rules or data model question:** `PLAN.md`, by section (`## 5` domain model, `## 6` rules, `## 9` money, `## 11` architecture).

## Core docs

| Doc | Size | What it is |
|---|---|---|
| `STATUS.md` | 8 KB | What is built on `main`, by area |
| `CHECKPOINT.md` | 12 KB | Missing work, human-blocked items, decisions to confirm |
| `PLAN.md` | 33 KB | Product and technical plan v3: roles, domain model, rules, architecture |
| `STORIES.md` | 37 KB | Epics, stories, Owns lists, tests-first lists, definition of done |
| `DECISIONS.md` | 40 KB (cap) | Append-only decision log, newest first — under the 40 KB cap; older entries in docs/history/decisions-archive-2026-12.md (see archive policy below) |
| `PWA_UI_Rules.md` | 13 KB | Mobile PWA tokens, button tiers, spacing, empty states |
| `FOLLOWUPS.md` | 14 KB | Register of small deferred items |
| `WORKER-BRIEF.md` | 7 KB | Brief for story agents |
| `PUSH_NOTIFICATIONS.md` | 9 KB | Every push trigger, policy and quick action |
| `LAUNCH.md` | 13 KB | Device QA matrix and rollout runbook |

## Area map

Doc, worker code (`src/worker/`), app code (`src/app/`). Area docs live in `docs/areas/`.

| Area | Doc | Worker | App |
|---|---|---|---|
| Events, one-offs | `events.md` | `events/` | `routes/events/`, `components/organizer/` |
| Terms, series, captains | `terms.md` | `terms/` | `routes/admin/terms/` |
| RSVP, allocation, close | `rsvp.md` | `rsvp/` (+ `src/domain/allocation/`) | `components/rsvp/` |
| Attendance | `attendance.md` | `attendance/` | `routes/me/attendance/` |
| Money: ledger, passes, claims, club fees | `ledger.md` | `ledger/`, `passes/` | `routes/money/`, `routes/admin/money/` |
| Receipts (Kvitto) | `receipts.md` | `receipts/` | `routes/money/receipts/`, `routes/admin/money/receipts/` |
| Auth, join, members | `auth.md`, `members.md` | `auth/`, `members/` | `auth/`, `routes/auth/`, `routes/join/`, `routes/admin/members/`, `routes/admin/approvals/`, `routes/profile/` |
| Notifications, push, inbox | `notifications.md` | `notifications/`, `broadcasts/` | `routes/inbox/`, `routes/admin/broadcast/` |
| Reminders, scheduler | `reminders.md`, `scheduler.md` | `reminders/`, `scheduler/` | `routes/admin/reminders/` |
| Polls, media | `polls.md` | `polls/`, `media/` | `routes/polls/`, `components/ImagePicker.tsx` |
| Share links, edge OG | `share.md` | `share/` | `routes/share/` |
| Settings, audit, privacy | `settings.md`, `audit.md` | `settings/`, `audit/`, `privacy/` | `routes/admin/settings/`, `routes/admin/audit/`, `routes/privacy/` |
| Shell, UI kit, SW, install | (`PWA_UI_Rules.md`) | n/a | `shell/`, `components/ui/`, `components/install/`, `src/sw/` |

## Ops, QA, history

- `ops/`: `local-dev.md` (setup), `db.md` (Hyperdrive, migrations), `budgets.md` (free-tier limits), `backups.md` (restore drill, deploy), `secrets.md`.
- `qa/`: `WHITEBOX-PLAN-v2.md` (plan), `FINDINGS.md` (per-iteration findings and cost baselines). Probes are in `tests/qa/`; helpers in `scripts/qa/`.
- `history/`: superseded plans and stories (v1, v2), discarded options, council review. Never read unless asked; never a source of truth.
- `../contracts/roster-import-v1/`: cross-repo deep-link contract.

## DECISIONS archive policy

- **Rule (#192, updated 2026-12-06):** the 60-day rule never bites on a young log (the oldest entry was 12 days old when this policy was first applied). The operative rule is the **~40 KB size cap** below; the 60-day rule remains for genuinely old entries.
- **Size cap:** archive the oldest entries (verbatim, newest first) until the live file is under 40 KB, into `docs/history/decisions-archive-YYYY-MM.md`. Applied 2026-12-06: 50 entries → `docs/history/decisions-archive-2026-12.md`; DECISIONS.md is now 40 KB.
- **Never archive** an entry that a still-open item or code comment cites by title; leave it, and fix the citation first.
- **When:** at each iteration close (or the first merge of a month). Archiving is a docs-only PR.
- **Agents:** never read `docs/history/`; use `grep` on it only when a live entry points there.

## Keeping this page true

Add a row when you add an area doc. If a doc's size drifts more than 25% from the table, update the table. This page stays under 5 KB; link, do not summarise.
