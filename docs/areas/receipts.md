# Receipts (Kvitto), epic E12

Period receipts ("Kvitto") for fees a member has fully paid, replacing the separate KvittoMaker app. The full spec is in [`docs/plans/RECEIPTS-PLAN-v6.md`](../plans/RECEIPTS-PLAN-v6.md); section numbers below refer to it. Decisions are in `docs/DECISIONS.md` (2026-12-17 through 2026-12-20). Flag: `receipts` (`FLAG_RECEIPTS`), `"on"` in production (`"off"` in preview), and receipts also need `FLAG_MONEY`.

**Status:** All E12 stories (`S12.0`–`S12.9`), hardening (`0015_receipts_hardening.sql`), and PDF layout `v2` (Plus Jakarta Sans, ISO dates) are merged, and `FLAG_RECEIPTS` is `"on"` in `wrangler.jsonc` for production. Real-device QA checklist lives in [`docs/LAUNCH.md`](../LAUNCH.md#11-receipts-kvitto--h4).

## Data (migration `0013_receipts`, `db/schema/receipts.ts`)
- `receipt`: one issued receipt, frozen at issue. Only `status`, `status_changed_*`, `void_reason` and `review_ack_*` change afterwards. Rows are never deleted. `layout_version` records which PDF layout draws it (§7.5).
- `receipt_entry`: the ledger charges a receipt covers and the kronor of each. The partial unique index `receipt_entry_one_active` allows a ledger entry on at most one **active** receipt. Voiding or reissuing sets `active = false`, which frees the entry.
- `receipt_number_seq`: gap-free counter per Stockholm year, giving numbers `YYYYNNNN` (e.g. `20270001`).
- `club_settings.receipt_*`: the recipient ("Betalningsmottagare") block, seeded with KvittoMaker's values and snapshotted onto each receipt.
- Shared types: `src/domain/receipts/types.ts`. Current layout version: `src/domain/receipts/layout-version.ts`.

## Domain (S12.1, `src/domain/receipts/`)
Pure functions with no DB access and no clock. Import everything from `src/domain/receipts/index.ts`.
- **Input:** `ReceiptInput = { rows, context, activeReceiptEntries }`, built from one read (§6.1):
  - `rows`: all of the member's ledger rows, plus `note`, `eventId` and `passId`;
  - `context`: terms, series, events, passes and `club_fee` rows, plain arrays keyed by id (see `context.ts`);
  - `activeReceiptEntries`: active `receipt_entry` rows, each with its receipt number.
- **Cash only** (DECISIONS 2026-12-17):
  - a receipt amount is `amountSek − nonCashCoverSek`; waivers, revocations and goodwill or opening-balance credit never count as paid;
  - `paidAt` is `max(charge.createdAt, last cash payment)`, and calendar-year statements use it.
- **API:**
  - `listPeriodOptions(input, { minYear })` → `ReceiptPeriodOption[]`;
  - `parsePeriodRef(kind, key, context)` throws `invalid_period`;
  - `buildPreview(input, ref, name)` → `{ preview, statement }` (async; throws `nothing_to_receipt`). `previewHash` covers the entries, the label and the default line layout, so any change in between gives `preview_stale`. Issue takes `statement.entries` as its `receipt_entry` rows;
  - `applyLineDescriptions`, `validatePayerName`, `validateAddress`, `normalizePersonnummer(raw, issuedOn)`, `formatReceiptNumber(year, seq)`, and `receiptIssueDate(clock.now())` → `{ issuedOn, year }`;
  - `reviewState({ rows, entries, reviewAckHash })` → `{ needsReview, stateHash, detail }` (async). It flags when the receiptable amount today differs from the stored amount in either direction, but not for a period move;
  - `memberReceiptedWithinCash(rows, activeEntries)` → `{ receiptedSek, cashSek, ok }`. Refuse Keep As Is with 409 `over_cash` when `ok` is false;
  - `formatCurrency` / `formatDateSwedish` and `RECEIPT_STRINGS` for the PDF.
- **Errors:** `ReceiptError.code` ∈ `invalid_period`, `nothing_to_receipt`, `personnummer_invalid`, `invalid_payer`, `invalid_lines`, `receipt_total_mismatch`, `receipt_sequence_exhausted`, `duplicate_row_id` (a caller bug: two ledger rows share an id).

## PDF engine (S12.3, `src/app/lib/receipt-pdf/`)
The PDF is drawn in the browser with `pdf-lib` from the frozen `ReceiptSnapshot` (plan §7). The server never renders PDFs. `src/app/lib/receipt-pdf/README.md` has the maintainer rules; this is the short version for people who use it.
- **API:**
  - `drawReceiptPdf(snapshot, { loadAssets? })` → `Uint8Array`. It throws `ReceiptPdfError` with `code` `receipt_not_active` (non-active snapshot, ⚑4) or `unknown_layout_version`. Same snapshot, same bytes;
  - `receiptFilename(snapshot)` → `kvitto-20270001-Anna-Andersson.pdf`;
  - `savePdf(bytes, filename)` → `"shared" | "downloaded" | "cancelled"`;
  - `zipPdfs([{ name, bytes }])` → ZIP, stored without compression;
  - `usePreparedPdf(snapshot)` → `{ status: "preparing" | "ready" | "error", bytes, filename, retry }`.
- **Save inside the tap (§7.4).** Pre-generate with `usePreparedPdf` when the sheet opens, show `Preparing…` until `status === "ready"`, then call `savePdf` **synchronously** in the click handler. Awaiting anything between the tap and `navigator.share` makes iOS reject the share.
- **Layout freeze (D22).** `layouts/v1.ts`, `public/receipts/v1/` and `golden/v1/` are frozen forever; `CURRENT_LAYOUT_VERSION` is now **`2`** (`layouts/v2.ts`, `public/receipts/v2/`, `golden/v2/` — **Plus Jakarta Sans** Regular + Bold, ISO 8601 dates `YYYY-MM-DD`, right-aligned Totals + compact `Betald` chevron, balanced 2-page pagination for 40-line receipts). `golden.test.ts` requires byte equality for both v1 and v2.
- **pdf-lib and fontkit are lazy, loaded once and together** (`engine.ts`), the first time a PDF is drawn, so only when a receipt sheet opens: never when the list or `/money` loads. Accepted budget (DECISIONS 2026-12-17): about 510 KB gzip of JS (`pdf-lib` 164 KB, fontkit 329 KB, `pako` 14 KB, layout 3 KB) plus about 463 KB of fonts and logo, so roughly 973 KB gzip (791 KB brotli) once, cached afterwards. The entry chunk is unchanged.
- **Printable text (`charset.ts`).** `RECEIPT_CHARSET_RANGES` and `isReceiptPrintable(text)` define what the fonts can print: U+0020-007E, U+00A0-00AC, U+00AE-0148, U+014A-017E (excludes soft hyphen `U+00AD`, `ŉ` `U+0149`, and `ſ` `U+017F`), and – — ‘ ’ “ ” • … €. The file has no browser or pdf-lib imports, so the Worker imports it too: S12.5 validates payer name, address and line descriptions with it (inline error). `drawReceiptPdf` also throws `ReceiptPdfError` `unprintable_text` rather than draw a blank glyph.
- **Assets** (`public/receipts/v1/`): Source Sans 3 Regular and Bold (OFL.txt alongside) and the logo (trimmed to the mark, drawn 78 pt wide). The browser fetches `/receipts/v1/...` and keeps them in memory. The service worker does not precache them (`receipts/**` is in `globIgnores`), and `public/_headers` serves them with `Cache-Control: public, max-age=31536000, immutable` (both #232).
- **Tests** run in jsdom/node under the `ui` project and load assets from disk via `loadAssetsFromDisk` (`test-support.ts`); `extractPdfText` reads text back out of a PDF through its ToUnicode maps.

### Future
- **Smaller fonts (candidate for layout v2).** v1 ships the full Source Sans 3 Regular and Bold files (about 403 KB gzip together), unmodified, because the files are frozen for years and a hand-rolled subsetter is a risk. For v2 the integrator can subset them to the charset with `pyftsubset` (fonttools), commit the output under `public/receipts/v2/fonts/` and add golden files for v2. Expected saving: about 330 KB of the roughly 973 KB first-PDF transfer.

## API (S12.5, `src/worker/receipts/`)
Plan §6, mounted at `/api/v1` by `routes.ts` (auto-registered). Files:
- `routes.ts`: handlers;
- `read.ts`: the one snapshot read and the view builders;
- `service.ts`: write transactions;
- `validate.ts`: payer and line text (printable set from `src/app/lib/receipt-pdf/charset.ts`);
- `http.ts`: body parsing and error mapping;

**Gates and guards, on every route:**
- `FLAG_RECEIPTS` **and** `FLAG_MONEY` must be on (read from `c.env` with `flagsFromEnv`). Otherwise every route answers 404 `not_found` to every caller the guard admits. Signed-out and pending callers still get 401/403 first, as on every `/api/v1` route (the `members/join.db.test.ts` sweep).
- `contextMiddleware()` is scoped to `/me/receipts/*`, `/admin/receipts/*` and `/admin/members/:memberId/receipts/*` only.
- Member routes: `requireGuard("member", { allowInactive: true })`, because exited members keep their receipts. Pending and erased members get 403; signed-out callers get 401.
- Admin routes: `requireGuard("admin")`.
- Every POST needs `Idempotency-Key` (the `idempotent` middleware, scoped per actor and concrete path, route label `POST /api/v1/...`). Receipts POSTs use its options:
  - 4xx answers aren't stored, so the same key can retry after the problem is fixed;
  - a 201 is stored as the locator `{ receiptId }` (no PII), and a replay is rebuilt from the database: 201 snapshot with `Idempotent-Replayed` while active, 410 `receipt_not_active` once replaced or voided (⚑4);
  - a retry whose HTTP record was lost finds the receipt by its derived idempotency key and answers the same way.
- Another member's receipt is **404** `receipt_not_found` on `/me/...` routes, admins included.

| Route | Guard | Returns | Errors |
|---|---|---|---|
| `GET /me/receipts` | member | `{ receipts: ReceiptListItem[] }`, active first, then replaced/voided, newest first | — |
| `GET /me/receipts/periods` | member | `{ periods: ReceiptPeriodOption[] }`, last 3 Stockholm years | — |
| `GET /me/receipts/preview?kind=&key=` | member | `ReceiptPreview` | 400 `invalid_period`, 409 `nothing_to_receipt`, 409 `unprintable_text` (`periodLabel`, `recipient.*`) |
| `POST /me/receipts` | member + key | 201 `ReceiptSnapshot` (locks `payer.name` to `member.displayName` and keeps canonical lines) | see "Issue errors" (includes 409 `over_cash`) |
| `GET /me/receipts/:id` | member | `ReceiptSnapshot` (active only) | 404; 410 `receipt_not_active` with `{ status, replacedById, replacedByNumber, voidReason }` and never lines, payer or recipient (⚑4) |
| `POST /me/receipts/:id/reissue` | member + key | 201 new `ReceiptSnapshot` (locks `payer.name` to current `member.displayName`, keeps frozen lines; updates address/personnummer) | 404, 409 `not_active`, 409 `over_cash`, payer/line errors |
| `GET /admin/receipts?status=&q=&kind=&key=` | admin | `{ receipts, needsReviewCount }`; needs review first, then active, then the rest. `needsReviewCount` is club-wide whatever the filter | 400 `invalid_status`, 400 `invalid_kind` |
| `GET /admin/receipts/:id` | admin | `AdminReceiptView` in any status; `stateHash` and `reviewDetail` only while active | 404 |
| `GET /admin/members/:memberId/receipts/periods` | admin | as the member route | 404 `member_not_found` |
| `GET /admin/members/:memberId/receipts/preview` | admin | as the member route | 404 `member_not_found`, as above |
| `POST /admin/members/:memberId/receipts` | admin + key | 201; when actor ≠ member, the member gets one `payment_status` inbox row (`push: false`) | 404 `member_not_found`, issue errors |
| `POST /admin/receipts/:id/reissue` | admin + key | 201; when actor ≠ member, the member gets the same inbox-only notice with the new number | 404, 409 `not_active`, 409 `over_cash` |
| `POST /admin/receipts/:id/void` | admin + key | `{ reason }` (1–500 after trim) → 200 `{ status: "voided" }` | 400 `invalid_reason`, 404, 409 `not_active` |
| `POST /admin/receipts/:id/keep` | admin + key | `{ stateHash }` → 200 `{ needsReview: false }` | 404, 409 `not_active`, 409 `review_state_changed`, 409 `over_cash` |

**Issue errors**, in the order they are checked:
1. 400 `invalid_body` (shape);
2. a receipt already stored under this request's key → 201 (active) or 410, replayed;
3. 404 `member_not_found` (admin route);
4. 409 `unprintable_text` for `recipient.<field>` (fix Receipt Details);
5. 400 `invalid_period`;
6. 409 `unprintable_text` for `periodLabel` (rename the term);
7. 409 `preview_stale` (hash differs);
8. 409 `nothing_to_receipt`;
9. 409 `over_cash` (active receipts plus this one would exceed the cash paid);
10. 400 `invalid_lines` (admin routes: count ≠ preview lines, or a description outside 1–120 characters); for a line, 409 `unprintable_text` if it is an unprintable server/frozen line (on member routes, tells the member to ask an admin; on admin routes, tells the admin to edit it), 400 if an admin typed it;
11. 400 `invalid_payer` / `personnummer_invalid`, then `unprintable_text` for the payer (400 on editable fields; 409 on member `payer.name` guiding them to Profile);
12. 409 `receipt_details_missing` (blank `orgName` or `orgNr` in settings);
13. 409 `preview_stale` again, if a concurrent issue took an entry; 409 `retry` on a database deadlock or serialization failure (nothing written, try again);
14. 409 `receipt_sequence_exhausted` (past 9999 in a year).

Every `unprintable_text` 409 carries `field` and a `message` saying who can fix it. Preview answers the recipient and period-label 409s too, before the member types anything. No receipts write lets a raw database error escape (`ReceiptWriteError` keeps only the Postgres code and constraint).

`unprintable_text` is a 400 with `field` set to `payer.name`, `payer.address` or `lineDescriptions[i]`: the text has characters outside the PDF's printable set.

**How it works**
- **One ledger read per request.** `loadMemberData` reads all of these in **one** `REPEATABLE READ, READ ONLY` transaction, and the domain builds the `ReceiptInput` from them:
  - the member and all their ledger rows;
  - their active `receipt_entry` rows;
  - the terms, plus the series, events, passes and club fees those rows point at;
  - for issue, the recipient block.
- **Issue** (§6.1): recompute the statement and its hash, check, apply the descriptions and validate. Then **one** short write transaction:
  1. `receipt_number_seq`: insert if missing, `SELECT … FOR UPDATE`, `+1`;
  2. insert `receipt` and `receipt_entry`;
  3. audit and notify;
  4. commit.

  A violation of `receipt_entry_one_active` rolls everything back, including the number, and answers `preview_stale`. The issue instant is one `clock.now()` per request; `receiptIssueDate` gives the year and `issuedOn`.
- **Reissue:**
  - lock the old receipt (it must be active and, on `/me`, the caller's); mark it `replaced` and free its entries;
  - insert a new receipt with the **same entries and amounts** and the old lines with the new descriptions;
  - it takes the new payer, the **current** recipient block and `CURRENT_LAYOUT_VERSION`;
  - refused with 409 `over_cash` when the member's active receipts exceed the cash they paid (same guard as Keep As Is); a receipt that is only flagged can be reissued and stays flagged;
  - the old `review_ack_hash`, `review_ack_at` and `review_ack_by` carry over unchanged, because the same entries give the same state hash.
- **Void:** lock the receipt, mark it `voided` with the reason, free its entries.
- **Keep As Is:** one read, then:
  - 409 `review_state_changed` unless `stateHash` equals the current `reviewState(...).stateHash`;
  - 409 `over_cash` unless `memberReceiptedWithinCash(rows, activeEntries).ok`;
  - otherwise store the hash in `review_ack_*`.
- **Needs review** comes from S12.1's `reviewState`, derived at read time; any change, in either direction, flags it. It is also true for every active receipt of a member whose active receipts exceed the cash they paid, and an ack can't silence that: `reviewDetail` then starts with `{ entryId: "over_cash", label: "Receipts exceed cash paid", was: "N kr receipted", now: "M kr paid" }`.
- **Lock order:** every write locks the old receipt (reissue only), then the number row, then `receipt_entry`, so issue and reissue can't deadlock each other.
- **Known scaling note:** `GET /admin/receipts` reads the ledger of every member with an active receipt on each call, to compute `needsReviewCount` and the over-cash flags. Fine at club size (tens of members); revisit with a cached count if the club grows to thousands.
- **Audit:** `receipt.issue`, `receipt.reissue`, `receipt.void` and `receipt.keep`, in the same transaction as the change. Audit rows hold no personnummer digits at all, only `payerName`, `hasAddress` and `hasPersonnummer`.
- **Immutability:** `wiring.test.ts` statically checks that:
  - updates on `receipt` set only `status`, `status_changed_*`, `void_reason` and `review_ack_*`;
  - `receipt_entry` updates only set `active: false`;
  - nothing deletes, and nothing writes the ledger.

## Rules already in force
- **The ledger is never written by receipts code.** Receipts only reference ledger rows.
- **Account deletion keeps receipts.** `POST /admin/members/:id/erase` leaves `receipt` and `receipt_entry` rows unchanged, because of the 7-year bookkeeping retention (DECISIONS ⚑1). `privacy.db.test.ts` asserts this.
- **Export:** `GET /me/export` includes a `receipts` array covering every status. It leaves out `issuedBy`, `statusChangedBy`, `reviewAckBy` and `idempotencyKey`.
- **Inbox-only notices:** `createNotifyPort(...).notify({ ..., push: false })` writes the inbox row only. Admin-issued receipts use it.

## Manual privacy requests (admins)
The in-app privacy screen is hidden (`FLAG_PRIVACY` off), so privacy requests are handled by hand:
- **Access request:** the member's receipts are in the `receipts` array of their export (`GET /me/export`).
- **Deletion request:** erasing the member leaves their issued receipts unchanged, including name, address and personnummer, because the club must keep accounting records for 7 years. Say so when replying to the member.

## UI kit (S12.4, `src/app/components/receipts/`)
Presentational components only: every action is a callback, nothing fetches, nothing imports the API layer. Screens (S12.6 member, S12.7 admin) own data, `usePreparedPdf` and the personnummer validator. Import from `components/receipts` (`index.ts`).

- **Get a receipt:** `PeriodKindTabs` (segmented control), `PeriodList` (only rows with items available are tappable), `ExcludedNote` (unpaid plus partly paid, no kr figure). `ReceiptSection` is the labelled section wrapper.
- **Receipts list:** `ReceiptList` + `ReceiptRow`. Active rows open the sheet. The closed `Past Receipts (N)` disclosure holds status-only rows (⚑4): a replaced row calls `onOpenReplacement(newId)`; a voided row is inert, with no chevron and no total.
- **Issue and reissue:** `IssueReceiptSheet` (`mode="issue" | "reissue"`) composed of `LineEditor` (editable wording, read-only amounts) and `PayerFields`. `validatePersonnummer` is a prop. `onSubmit` returns a promise: resolve = issued, reject = the error shows in the footer and every typed value stays. `rememberPayer={false}` for admin issue-for-member (no toggle, no storage read or write).
- **Receipt sheet:** `ReceiptSheet` with `pdf={{ status, onSave, onRetry }}` and `touch`. `onSave` runs synchronously in the tap handler (iOS user-gesture rule, plan §7.4). Non-active receipts never show a PDF button. `adminSlot` takes `{ banner, headerAction, summaryExtra, review }`.
- **Helpers:** `StatusPill`, `periodLabelForUi()` (Swedish label to English), `formatKr()`, `formatIssuedDate()`, and `useRememberedPayer()` / `clearRememberedPayer()` (localStorage `bcq.receipt-payer.v1`, `{ address, personnummer }`). Call `clearRememberedPayer()` on sign-out.
- **Styling:** `receipts.css` builds on the `ui.css` tokens (`bcq-rcpt-*` classes). Money is `tabular-nums`, receipt numbers are `font-mono`, targets are 44 px, inputs are 16 px.

## Screens (S12.6–S12.8)
All three routes are lazy-loaded and gated on both `FLAG_MONEY` and `FLAG_RECEIPTS`.

- **Member (`/money/receipts`, S12.6):** `src/app/routes/money/receipts/`. Linked from `/money` with a non-double-counting `{n} ready` badge (sums `calendar_year` `availableCount`, falling back to the largest kind sum). Supports period selection (`Term`, `Club Year`, `Calendar Year`), issue/reissue with `Idempotency-Key` per submit attempt, `usePreparedPdf` download/share, status-only `Past Receipts (N)` rows (⚑4), and clearing `bcq.receipt-payer.v1` on sign-out (`SignOutPage.tsx`).
- **Admin register (`/admin/money/receipts`, S12.7):** `src/app/routes/admin/money/receipts/`. Linked from `/admin/money` (with `Needs Review` badge) and `/admin/money/members/:id` (elevated `Receipt` button to issue on a member's behalf with `rememberPayer={false}`). Search (200 ms debounced), status filter chips (`Needs Review`, `Active`, `Replaced`, `Voided`, `All`), `Keep As Is` review confirmation, and `Fix Details` / `Void Receipt` inside the `⋯` overflow `ActionSheet`.
- **Bulk receipts + ZIP (`/admin/money/receipts/bulk`, S12.8):** `src/app/routes/admin/money/receipts/bulk/`. Desktop-only (`>= 768 px`; smaller viewports show `Open on a Computer`). Five-step wizard (`Period` → `Payer Details` CSV → `Review` → `Issue` → `Results`), sequential issuing with deterministic keys `bulk-receipt:{kind}:{key}:{memberId}`, replays labeled `Already Issued` and included in `kvitton-{slug}.zip`, `410` excluded from ZIP and `Retry Failed`, and `Retry Failed` re-previewing only `preview_stale` rows.

## End-to-end tests (S12.9)
- `tests/e2e/receipts.spec.ts` runs across Desktop Chrome, iPhone/WebKit, and Android/Pixel 7 using `page.route()` with a deterministic in-memory store (`serviceWorkers: "block"`) while loading the real `/receipts/v1/` fonts and logo to verify `%PDF` magic bytes, filename, voiding/freed items, bulk desktop/mobile gate, and axe WCAG 2A/2AA compliance on all 3 routes. Server-side Postgres invariants (issue, replay, concurrency, authz, review, retention) are covered in `src/worker/receipts/*.db.test.ts`.
