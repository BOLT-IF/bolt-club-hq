# Receipts epic E12 — handoff state (2026-12-18)

For the next agent picking this up. Read `docs/plans/RECEIPTS-PLAN-v6.md` for the full spec (approved by Ashok). This file records what has landed since, every integrator ruling made after v6 (these override the plan text; a formal v7 should be cut from v6 + this list when work resumes), what remains, and the operational gotchas.

## Where the build stands

**Merged to main:** #226 S12.0 contract · #228 PDF deps · #230 plan v6 · #227 S12.2 settings · #229 S12.4 UI kit · #232 asset config (SW precache skip + `/receipts/*` immutable cache) · #231 S12.1 domain (independently reviewed) · #233 S12.3 PDF engine.

**Open:** PR **#234 — S12.5 worker API** (`story/s12.5-receipts-api`). Built, all rulings applied, full suite 1661 passed locally. **Not yet reviewed.** The next step for the next agent:
1. Give #234 an independent adversarial review (the S12.1 review pattern: fresh high-effort agent, no edits, evidence-backed findings; the S12.1 review is in the transcript of 2026-12-17 and found two majors, both fixed).
2. Verify the fixes, wait for CI, squash-merge (see authority below).
3. Then spawn W3: S12.6 (member screens) and S12.7 (admin register) in parallel from main — both have all dependencies merged. S12.8 stacks on S12.7. S12.9 last.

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

S12.5 (API):
- Payer name / address / line descriptions validated with `isReceiptPrintable` → 400 `unprintable_text` (field named).
- **Keep As Is** and **reissue** both refuse with 409 `over_cash` when the member's active receipts exceed cash paid. A merely flagged receipt can be reissued (stale amounts stay flagged).
- A reissue copies `review_ack_hash/at/by` unchanged; an admin reissue for another member sends the `push: false` inbox item with the new number; a self-reissue sends nothing.
- Audit rows store `payerName`, `hasAddress`, `hasPersonnummer` only — **no personnummer digits in any form**.
- Check order: flags/guards → `preview_stale` before `nothing_to_receipt` (per §6.1). Flags off still yields 401 signed-out / 403 pending (repo-wide sweep requires it), 404 for everyone past those checks.
- S12.5 signature notes for S12.6/S12.7 clients: `previewHash` object form; `normalizePersonnummer(raw, issuedOn)`; `GET /me/receipts/:id` → 410 `receipt_not_active` with `{ status, replacedById, replacedByNumber, voidReason }` and no drawable data.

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
