# Receipts epic E12 — handoff state (2026-12-18)

For the next agent picking this up. Read `docs/plans/RECEIPTS-PLAN-v6.md` for the full spec (approved by Ashok). This file records what has landed since, every integrator ruling made after v6 (these override the plan text; a formal v7 should be cut from v6 + this list when work resumes), what remains, and the operational gotchas.

## Where the build stands

**Merged to main (W0–W2 complete):** #226 S12.0 contract · #228 PDF deps · #230 plan v6 · #227 S12.2 settings · #229 S12.4 UI kit · #232 asset config · #231 S12.1 domain · #233 S12.3 PDF engine · #235 earlier handoff · #236 S12.5 Owns grant · **#234 S12.5 worker API** (merged 2026-12-18 after **two adversarial reviews** — both returned REQUEST CHANGES; all findings fixed and the reviewers' probes re-run by the integrator, 61/61 green).

**Nothing is open.** The next step for the next agent:
1. Spawn W3 in parallel from main: **S12.6 (member screens)** and **S12.7 (admin register & issue-for-member)** — all their dependencies (S12.3, S12.4, S12.5) are merged. Give each a worktree, the S12.2/S12.4 setup notes below, and require screenshots for integrator review.
2. S12.8 (bulk ZIP) stacks on S12.7. S12.9 (E2E, docs, device QA) last.
3. Merge with Ashok's standing authority ("Yes, keep merging" and, for #234 specifically, "Yes, merge it", both 2026-12-18); he sometimes merges green PRs himself — check PR state first.

**Not started:** S12.6, S12.7, S12.8, S12.9. Story specs: plan v6 §9 plus the rulings below. `FLAG_RECEIPTS` is off everywhere; nothing is user-visible yet.

## Integrator rulings after v6 (all recorded in docs/DECISIONS.md by their stories; treat as the spec)

Money rules (Ashok confirmed directly):
- **Cash only:** receiptable = charge − non-cash cover. Only `kind: "payment"` rows are cash. Waivers, partial reversals (incl. `revocation`), negative manual adjustments and negative opening balances are not.
- **paidAt** = max(charge.createdAt, createdAt of the credit row supplying the last **cash** kronor). Prepaid credit lands in the charge's year.

S12.1 (review fixes):
- `previewHash` covers `{ ref, periodLabel, entries, lines }` — the label and the default lines in order, so regrouped/relabelled lines are caught as `preview_stale`.
- `normalizePersonnummer(raw, issuedOn)` takes the issue date; birth dates in the future are rejected; the `-` century picks the most recent non-future date.
- Needs-review flags **any** change to a linked entry's receiptable amount (not only decreases). A period move alone is not flagged.
- `memberReceiptedWithinCash(rows, activeEntries)` → `{ receiptedSek, cashSek, ok }`.
- Text is validated by code point; control chars and malformed Unicode rejected; address allows `\n` only, max 3 lines. Default descriptions are clamped to 120 code points so they always pass validation (bulk issue sends defaults back).
- `classifyCharges` throws on duplicate row ids.

S12.3 (PDF layout, frozen as layout v1):
- Row padding 6 pt above and below (25.5 pt rows); totals space reserved only for the last row; the last row moves with the totals; no header-only pages. 40 lines → 3 pages.
- Logo drawn 78 pt wide (trimmed, quantised to ≤80 KB, 576 px source).
- Full Source Sans 3 fonts (no subsetting — a hand-written subsetter was rejected; subsetting with proper tooling is a v2 candidate, ~330 KB saving).
- `charset.ts` (in `src/app/lib/receipt-pdf/`, shared with the Worker): U+0020–007E, U+00A0–017F, 9 punctuation/€ code points, plus `\n`. `isReceiptPrintable`; `drawReceiptPdf` throws `unprintable_text`.
- First PDF per device ≈ 973 KB gzip (791 KB brotli), once; assets cached immutable via `public/_headers`.

S12.5 (API) — including the two-review fix round (all confirmed by the integrator's local probe re-run):
- Payer name / address / line descriptions validated with `isReceiptPrintable` → 400 `unprintable_text` (field named). **Also:** an unprintable period label or Receipt Details field is refused with **409** `unprintable_text` at preview AND issue (reissue checks Receipt Details and the frozen label), with a message naming who can fix it; a line sent back unchanged (a default) gets 409 with "edit it on the issue sheet"; a receipt frozen with an unprintable label cannot be reissued — void and issue a new receipt.
- **Over-cash (Ashok approved "Refuse + un-silenceable flag"):** issue (member AND admin routes), Keep As Is and reissue all refuse 409 `over_cash` when the member's active receipts would exceed cash paid. While a member is over cash, every active receipt of theirs is flagged Needs Review and **an ack cannot silence it**; voiding clears it. `reviewDetail` gains an over-cash pseudo-entry `{ entryId: "over_cash", label: "Receipts exceed cash paid", was: "{receipted} kr receipted", now: "{cash} kr paid" }` — **S12.6/S12.7 must render this entry** like any other review detail.
- A reissue copies `review_ack_hash/at/by` unchanged; an admin reissue for another member sends the `push: false` inbox item with the new number; a self-reissue sends nothing.
- Audit rows store `payerName`, `hasAddress`, `hasPersonnummer` only — **no personnummer digits in any form**. The personnummer test sweeps **every public table** after member and admin issues; only `receipt` may match. Any new table added later must keep this clean.
- **Idempotency (the reviews' biggest catch):** receipts POSTs use three new middleware options in `src/worker/core/idempotency.ts` (all default to the old behaviour for every other route): `cacheClientErrors: false` (a 4xx releases the claim, so the same key can retry — S12.8 bulk re-runs depend on this), `storeResponse` (receipts store only a `{ receiptId }` locator — no payer/PII in `idempotency_record`), and `replayResponse` (a replay is rebuilt from the DB: 201 snapshot while active, **410 `receipt_not_active` once voided/replaced**). **S12.6/S12.7 note:** a replayed POST can therefore return 410 — handle it exactly like the GET 410 path (close the sheet, `This receipt is no longer valid.`, refresh).
- Retry after the idempotency record was lost (cleanup after a Worker death): issue and reissue look the stored receipt up by key **before** the ledger read — 201 if active, 410 if not.
- **No raw database errors** leave receipts writes: they become `ReceiptWriteError` carrying only the Postgres code and constraint. Postgres deadlock (40P01) / serialization failure (40001) → **409 `retry`**. Issue and reissue take locks in the same order (old receipt → number → entries), so they cannot deadlock each other.
- Check order: flags/guards → `preview_stale` before `nothing_to_receipt` (per §6.1). Flags off still yields 401 signed-out / 403 pending (repo-wide sweep requires it), 404 for everyone past those checks. Invalid `?kind=` on the admin register → 400 `invalid_kind`.
- S12.5 signature notes for S12.6/S12.7 clients: `previewHash` object form; `normalizePersonnummer(raw, issuedOn)`; `GET /me/receipts/:id` → 410 `receipt_not_active` with `{ status, replacedById, replacedByNumber, voidReason }` and no drawable data.
- Known scaling note (recorded in the area doc): `GET /admin/receipts` loads every member's ledger for `needsReviewCount` on each call — fine at club size, revisit if the club grows.

S12.4 (UI kit): counts pluralised; excluded note shows a count only (no kr); reissue sheet titled `Fix Receipt {number}`; `adminSlot` = `{ banner, headerAction, summaryExtra, review }`; `rememberPayer={false}` never reads or writes storage; PDF error state `Couldn't prepare the PDF` + `Try Again`; `periodLabelForUi()` for English labels; `Nothing ready yet` for empty periods; Save/Download via `usePreparedPdf` (synchronous in the tap handler — iOS gesture rule).

## Human gates (block go-live, not the build)

- **H2 treasurer:** may receipts print personnummer, and does keeping receipts through deletion match the club's bookkeeping? (Deletion keeps receipts; legal basis Bokföringslagen 7-year retention.)
- **H3 visual sign-off:** compare the golden PDFs with `kvittoMaker/public/ex1.pdf` and `ex2.pdf`. Renders: `../bolt-club-hq.story-s12.3-receipt-pdf/test-results/s12.3/*.png` (worktree may be gone — regenerate from the golden fixtures).
- **H4 real devices:** the §8.3 matrix (plan v6) on iPhone Safari, iPhone PWA, Android Chrome, Android PWA. Only after H2+H4: flip `FLAG_RECEIPTS` to `on` in `wrangler.jsonc` production vars.

## Operational notes for the next agent

- **GitHub:** gh is authed as `bashok001` on github.com (the work account can't push to BOLT-IF). Merge authority: Ashok re-confirmed "Yes, keep merging" on 2026-12-18 — merge receipts PRs when CI is green and review passes. **Ashok sometimes merges green PRs himself; check PR state before merging.** Sentry may re-ask; quote his answer.
- **Commit signing:** repo signs via 1Password; sub-agents can't approve the prompt. Unsigned commits on story branches are approved (`git -c commit.gpgsign=false ...`). Never change git config.
- **Worktrees:** sub-agents symlink `node_modules` from the main checkout. `.gitignore` doesn't match the symlink — **stage explicit paths, never `git add -A`**. Never `npm install`/`npm ci` (registry flakiness; packages are all present).
- **Stacked PRs:** squash-merges delete the base branch and orphan stack children; rebase with `git rebase --onto origin/main <old base tip>`, force-push with lease, retarget or reopen PRs. Diff for Owns checks against `origin/main...HEAD`.
- **CI flake:** e2e shards intermittently die on a 10-minute Playwright install timeout (infra, not code) — `gh run rerun <id> --failed`.
- **DB tests:** `export DATABASE_URL=postgres://postgres:postgres@localhost:5432/club_test`; docker at `~/.rd/bin/docker`; container usually already running.
- **Docs debt:** `docs/DECISIONS.md` is over its 40 KB cap (policy #192) — archive the oldest entries to `docs/history/` in a docs-only PR.
- **Plan versions:** never edit a released plan file; next is v7, cut from v6 + the rulings above. Discarded content goes to `RECEIPTS-PLAN-discarded.md`.
- **Security follow-up (integrator):** `src/worker/index.ts:14` logs `String(error)` for every 500 — raw database error text can carry PII from any route. Receipts no longer produces such errors (`ReceiptWriteError`), but the logger itself should be hardened to log error names/codes, not messages.
- **Review pattern that worked:** spawn an independent reviewer (top model, max effort, own scratch worktree, "no edits, evidence-backed, probe with real requests") for every money-critical story (S12.1, S12.5 got it; S12.8 should too). Two independent reviews of S12.5 caught four majors between them, including one the other missed (the issue/reissue lock-order deadlock). Budget them explicitly and interrupt if a reviewer stalls with no worktree activity (one did).
