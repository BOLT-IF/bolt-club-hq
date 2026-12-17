# Receipts (Kvitto), epic E12

Period receipts ("Kvitto") for fees a member has fully paid, replacing the separate KvittoMaker app. The full spec is in [`docs/plans/RECEIPTS-PLAN-v6.md`](../plans/RECEIPTS-PLAN-v6.md); section numbers below refer to it. Decisions are in `docs/DECISIONS.md` (2026-12-17). Flag: `receipts` (`FLAG_RECEIPTS`). It is `"off"` in production and preview until the treasurer check (H2) and real-device QA (H4) pass, and receipts also need `FLAG_MONEY`.

**Status:** S12.0 contract merged. S12.1 domain built. S12.3 PDF engine built (see "PDF engine"). S12.2 and S12.4–S12.9 not built yet. S12.9 completes this doc.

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
- **Layout freeze (D22).** `layouts/v1.ts`, `public/receipts/v1/` and `golden/v1/` never change once merged; any visual change is a new version (see the README). `golden.test.ts` requires byte equality.
- **pdf-lib and fontkit are lazy, loaded once and together** (`engine.ts`), the first time a PDF is drawn, so only when a receipt sheet opens: never when the list or `/money` loads. Accepted budget (DECISIONS 2026-12-17): about 510 KB gzip of JS (`pdf-lib` 164 KB, fontkit 329 KB, `pako` 14 KB, layout 3 KB) plus about 463 KB of fonts and logo, so roughly 973 KB gzip (791 KB brotli) once, cached afterwards. The entry chunk is unchanged.
- **Printable text (`charset.ts`).** `RECEIPT_CHARSET_RANGES` and `isReceiptPrintable(text)` define what the fonts can print: U+0020-007E, U+00A0-017F, and – — ‘ ’ “ ” • … €. The file has no browser or pdf-lib imports, so the Worker imports it too: S12.5 validates payer name, address and line descriptions with it (inline error). `drawReceiptPdf` also throws `ReceiptPdfError` `unprintable_text` rather than draw a blank glyph.
- **Assets** (`public/receipts/v1/`): Source Sans 3 Regular and Bold (OFL.txt alongside) and the logo (trimmed to the mark, drawn 78 pt wide). The browser fetches `/receipts/v1/...` and keeps them in memory. They must not be precached by the service worker.
- **Tests** run in jsdom/node under the `ui` project and load assets from disk via `loadAssetsFromDisk` (`test-support.ts`); `extractPdfText` reads text back out of a PDF through its ToUnicode maps.

### Future
- **Smaller fonts (candidate for layout v2).** v1 ships the full Source Sans 3 Regular and Bold files (about 403 KB gzip together), unmodified, because the files are frozen for years and a hand-rolled subsetter is a risk. For v2 the integrator can subset them to the charset with `pyftsubset` (fonttools), commit the output under `public/receipts/v2/fonts/` and add golden files for v2. Expected saving: about 330 KB of the roughly 973 KB first-PDF transfer.
- **Long-lived caching.** `/receipts/vN/*` never changes, so it can be served with `Cache-Control: public, max-age=31536000, immutable` through a `public/_headers` rule. Today it uses the platform default (revalidate with ETag).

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
