# Receipts (Kvitto) in BOLT HQ — Plan v6

Status: **v4 approved by Ashok (2026-12-17 17:47). v5 and v6 hold integrator corrections made during the build.** Author: root agent (architect/integrator).

Changes from v5 (integrator decisions while reviewing S12.1, S12.2 and S12.4; each is also recorded in `docs/DECISIONS.md` by its story):
- **Receipts count cash only (§4.1).** The receiptable amount is the charge minus *all* non-cash cover, not just waivers. Only `kind = "payment"` rows are cash. Waivers, partial reversals (such as a pass revocation), negative manual adjustments and negative opening balances are not. Without this, a revoked pass that nobody paid for would be receiptable.
- **Paid-at (§4.2)** = `max(charge.createdAt, createdAt of the credit row that supplied the last cash kronor)`. Money paid in advance counts when the charge is created, so a January session prepaid in December lands in January's year. This matches D14 ("the date the charge became fully paid").
- **Needs-review (§4.7)** uses the same cash-only formula.
- **UI copy (§8.1):**
  - the not-fully-paid note shows a count only, with no kronor;
  - every count is pluralised;
  - reissue mode is titled `Fix Receipt {number}`, and the issue-mode helper is not shown in reissue mode;
  - the PDF error state is `Couldn't prepare the PDF` plus `Try Again`;
  - `adminSlot` is an object of optional nodes;
  - Swedish-to-English period labels come from `periodLabelForUi()` in the UI kit.
- **S12.2 paths:** settings live at `/admin/settings`, not `/settings`, and a partial `receipt` block merges over the saved values.
- **Deps landed:** `chore/pdf-deps` merged as #228, so gate H1 is closed.

Changes from v4 (v5), found while building S12.0. No product behaviour changed:
- **Export moved into S12.0.** Adding the receipt tables makes the existing schema-driven privacy test fail CI, so the contract PR can't merge without classifying them. S12.0 now owns `src/worker/privacy/export.ts` and `src/worker/privacy/privacy.db.test.ts`: the export, its test, and the "erasure keeps receipts" check. S12.5 no longer owns those files, and its test 15 is already covered.
- **The export also leaves out admin actor columns** (`issuedBy`, `statusChangedBy`, `reviewAckBy`), the same way it already treats `grantedBy`, `decidedBy` and `createdBy`.
- **Real file paths:**
  - the notify test is `src/worker/notifications/notify.db.test.ts`;
  - the migration test is `src/worker/core/db/receipts-migration.db.test.ts`;
  - S12.0 also owns `db/schema/club.ts` (settings columns), `drizzle.config.ts` (drizzle-kit reads schema files from it) and `worker-configuration.d.ts` (flag typings).
- **PDF packages split into their own PR.** On 2026-12-17 the PayPal registry returned 403 for `pdf-lib`, `@pdf-lib/fontkit`, `fflate` and `pako` at 17:48, after serving them earlier the same day. The install moves to a separate small PR, `chore/pdf-deps`, that only touches `package.json` and `package-lock.json`. S12.3 and S12.8 depend on it; nothing else does. See gate H1.

Unchanged from v4: everything else, including decisions ⚑1–⚑7, D22 and the overall UI spec.

Cut content is in `RECEIPTS-PLAN-discarded.md`.

Versioning: never edit this file after review starts. Revisions go to `RECEIPTS-PLAN-v7.md`, and anything cut goes to `RECEIPTS-PLAN-discarded.md`.

Source app being folded in: `../kvittoMaker` (Next.js + Puppeteer). BOLT HQ keeps its look and its Swedish receipt text, and re-uses its formatting rules, but **not its code or runtime** (Puppeteer cannot run on Cloudflare Workers).

---

## 0. How to use this plan (agents read this first)

1. Read `AGENTS.md`, `docs/INDEX.md`, `docs/PWA_UI_Rules.md` (UI stories), then **only your story's section** (§9) plus the sections it links to.
2. Your story's **Owns** list is the only set of paths you may edit (CI enforces it). Shared allow-list: `docs/DECISIONS.md`, `docs/areas/`, `tests/e2e/`.
3. Tests first: commit failing tests from your **Tests first** list, then make them pass.
4. **Do not invent behaviour.** If something is not specified here, stop and ask the integrator (root agent). Every answer goes on top of `docs/DECISIONS.md`.
5. Money is whole kronor (`integer`). Time comes only from the injected `Clock`. All Stockholm-time maths goes through `src/domain/stockholm.ts`.

---

## 1. Product decisions (from the interview, 2026-12-17)

| # | Topic | Decision |
|---|---|---|
| D1 | Document type | **Receipts only** (Kvitto, "Betald"). No invoices (Faktura). |
| D2 | Who | **Members** self-serve their own; **admins** can issue for any member, keep a register, void, and bulk-issue. |
| D3 | Unit | **Period statement**: one receipt covers one member's paid items for one period. |
| D4 | Periods | Presets only: **Term** (e.g. Vårtermin 2027), **Club year** (2026/27 = Fall 2026 + Spring 2027), **Calendar year** (2027). No free date range. |
| D5 | Lines | Only **fully paid** charges. Grouped into lines, not one line per session (§4.4). Unpaid or partly paid charges are excluded and shown in the app as a note, never on the PDF. |
| D6 | Numbering | Issued once and **frozen**: the first issue creates a number and a snapshot, and every later download draws the identical PDF. |
| D7 | Number format | `YYYYNNNN`: the Stockholm year of issue plus a 4-digit sequence, gap-free per year (e.g. `20270001`). |
| D8 | Payer details | Name is pre-filled and editable. **Address and personnummer are typed at issue time.** They are stored only inside the receipt snapshot, never on the profile. |
| D9 | Prefill | Address and personnummer are remembered **on this device only** (localStorage), behind a toggle that is on by default. |
| D10 | Typos | **Reissue**: a new number, and the old receipt gets status `replaced` ("Ersatt"). Members can reissue their own; admins can reissue anyone's. |
| D11 | Club block | The "Betalningsmottagare" details move to **admin club settings → Receipt Details**, seeded with KvittoMaker's values and snapshotted onto each receipt. |
| D12 | PDF engine | **Drawn in the browser with `pdf-lib`** from the frozen snapshot. The server never renders PDFs. |
| D13 | Fonts | **Open-licence (OFL) lookalikes.** Penumbra Sans and Matteo are never committed (the repo is public). |
| D14 | Period attribution | **Term and club-year** statements group by what the charge was *for* (its term). **Calendar-year** statements group by the date the charge became *fully paid*. |
| D15 | Overlap | **No double-receipting**: a ledger entry can be on at most one *active* receipt, enforced by a DB unique index. |
| D16 | Guest fees | **Included, not labelled.** They merge into the member's term-fee line. |
| D17 | Admin tools | Issue for a member · Receipts register · Bulk ZIP for a period (desktop only) · Void with a reason. |
| D18 | Line wording | Generated Swedish text that the issuer can **edit per line** before issuing. **Amounts are never editable.** |
| D19 | Later reversals | **Flag for review** ("Needs Review"). Nothing changes automatically; an admin either voids or chooses **Keep As Is**. |
| D20 | Bulk payer data | Name-only by default. An admin can upload an **optional CSV** (`email,address,personnummer`). |
| D21 | Entry points | A **Receipts** row on `/money`. **No push notifications.** When an admin issues a receipt for a member, the member gets an inbox item only. |

### 1.1 Follow-up decisions (all confirmed by Ashok, 2026-12-17; the ⚑ markers in the text refer to these)

| # | Topic | Decision |
|---|---|---|
| ⚑1 | Account deletion | A deletion request does **not** cover issued receipts. They keep payer name, address and personnummer unchanged. The legal basis is Bokföringslagen's 7-year retention of accounting records (the GDPR Art. 17(3)(b) legal-obligation exception). Recorded in DECISIONS and in the receipts area doc for the admin who handles deletion requests by hand. The hidden privacy screen (`FLAG_PRIVACY = "off"`) is not changed. The backend data export (`GET /me/export`) includes receipts. |
| ⚑2 | Date label | The PDF prints **`Datum:`**, not KvittoMaker's English `Date:`. |
| ⚑3 | Period on the PDF | The PDF prints **`Avser: {periodLabel}`** under the date (e.g. `Avser: Vårtermin 2027`). |
| ⚑4 | Voided and replaced receipts | **Not downloadable by anyone.** Members see a status row only. Admins see a read-only on-screen view in the register, with no PDF. The server refuses to give members the data needed to draw a non-active receipt. Authenticity checks ("is receipt 20270004 valid?") are answered by an admin searching the register. |
| ⚑5 | Opening balances | `opening_balance` entries are **excluded** from receipts. |
| ⚑6 | Term line wording | Pass, drop-in and guest charges in a term share **one description**, `Terminsavgift för badmintonspel, {termLabel}`, split into lines by unit price. |
| ⚑7 | Feature flag | A new flag, **`FLAG_RECEIPTS`**, is `off` in preview and **`off` in production until gate H4 passes**, then switched on. Receipts also require `FLAG_MONEY`. |
| D22 | Layout freeze | A receipt always redraws with the layout version it was issued with. Released layout versions are never edited (§7.5). |

---

## 2. Human gates (block the build; owner = Ashok unless noted)

| Gate | Blocks | What is needed |
|---|---|---|
| ~~H1 — npm packages~~ | — | **Closed 2026-12-17.** Ashok refreshed the registry token, and #228 landed `pdf-lib@1.17.1`, `@pdf-lib/fontkit@1.1.1` and `fflate@0.8.4` on main (lock entries resolve from `registry.npmjs.org`). |
| **H2 — Treasurer** | `FLAG_RECEIPTS=on` in production | Confirm receipts may print personnummer, and that keeping issued receipts through deletion requests (⚑1) matches how the club keeps its books. |
| **H3 — Visual sign-off** | S12.6 merge | The root agent produces 3 sample PDFs (1 line, 6 lines, 40 lines/2 pages) from S12.3. Ashok compares them with `kvittoMaker/public/ex1.pdf` and `ex2.pdf`. |
| **H4 — Real devices** | `FLAG_RECEIPTS=on` in production | Run the §8.3 matrix on iPhone Safari, iPhone installed PWA, Android Chrome and Android installed PWA. |

---

## 3. Data model — migration `0013_receipts.sql` (S12.0, integrator only)

Expand-only, single linear chain. Drizzle schema goes in a new `db/schema/receipts.ts`, re-exported wherever the other schema files are aggregated.

```sql
CREATE TYPE receipt_period_kind AS ENUM ('term', 'club_year', 'calendar_year');
CREATE TYPE receipt_status      AS ENUM ('active', 'replaced', 'voided');

-- Gap-free per-year counter. Row-locked inside the issuing transaction.
CREATE TABLE receipt_number_seq (
  year      integer PRIMARY KEY,
  last_seq  integer NOT NULL DEFAULT 0
);

CREATE TABLE receipt (
  id                    text PRIMARY KEY,                 -- "rcp_<idempotencyKeyHash>"
  number                text NOT NULL UNIQUE,             -- "20270001"
  member_id             text NOT NULL REFERENCES member(id),
  period_kind           receipt_period_kind NOT NULL,
  period_key            text NOT NULL,                    -- term.id | "2026" (club year) | "2027"
  period_label          text NOT NULL,                    -- Swedish, frozen: "Vårtermin 2027" | "Verksamhetsår 2026/27" | "Kalenderår 2027"
  issued_at             timestamptz NOT NULL,             -- from Clock
  issued_by             text NOT NULL REFERENCES member(id),
  status                receipt_status NOT NULL DEFAULT 'active',
  replaces_receipt_id   text REFERENCES receipt(id),
  status_changed_at     timestamptz,
  status_changed_by     text REFERENCES member(id),
  void_reason           text,
  review_ack_hash       text,                             -- see §4.7
  review_ack_at         timestamptz,
  review_ack_by         text REFERENCES member(id),
  payer_name            text NOT NULL,
  payer_address         text,
  personnummer          text,
  recipient_snapshot    jsonb NOT NULL,                   -- ReceiptRecipient (§5)
  lines                 jsonb NOT NULL,                   -- ReceiptLine[] (§5)
  total_sek             integer NOT NULL CHECK (total_sek > 0),
  layout_version        integer NOT NULL,                 -- CURRENT_LAYOUT_VERSION at issue (§7.5); never changed afterwards
  idempotency_key       text NOT NULL UNIQUE
);
CREATE INDEX receipt_member_idx ON receipt(member_id, issued_at DESC);

-- Which ledger charges a receipt covers, and how many kronor of each.
CREATE TABLE receipt_entry (
  receipt_id       text NOT NULL REFERENCES receipt(id),
  ledger_entry_id  text NOT NULL REFERENCES ledger_entry(id),
  amount_sek       integer NOT NULL CHECK (amount_sek > 0),
  active           boolean NOT NULL DEFAULT true,         -- false once receipt is replaced/voided
  PRIMARY KEY (receipt_id, ledger_entry_id)
);
-- D15: one active receipt per ledger entry, enforced by the database.
CREATE UNIQUE INDEX receipt_entry_one_active ON receipt_entry(ledger_entry_id) WHERE active;

-- D11: club details for receipts (seeded with KvittoMaker's values).
ALTER TABLE club_settings
  ADD COLUMN receipt_org_name       text NOT NULL DEFAULT 'BOLT Idrottsförening',
  ADD COLUMN receipt_org_nr         text NOT NULL DEFAULT '802552-8749',
  ADD COLUMN receipt_address_line1  text NOT NULL DEFAULT 'Krögers Promenad 1',
  ADD COLUMN receipt_address_line2  text NOT NULL DEFAULT 'Sollentuna 191 37',
  ADD COLUMN receipt_email          text NOT NULL DEFAULT 'styrelsen.boltif@gmail.com',
  ADD COLUMN receipt_reference      text NOT NULL DEFAULT 'Ashok Bommisetti';
```

Notes:
- The **ledger is not touched.** Receipts only reference ledger rows.
- A receipt row is never deleted. Only `status`, the `status_*`/`void_reason` fields and the `review_ack_*` fields may change after insert, and `receipt_entry.active` may flip from true to false. All other columns are immutable (enforced in code; tested).

---

## 4. Domain rules (pure functions, `src/domain/receipts/`, story S12.1)

All inputs are plain data and every function is deterministic. No DB access and no `Date.now()`.

### 4.1 Receiptable charge
A ledger entry `e` is a **candidate** when all of these hold:
- `e.amountSek > 0` and `e.kind ∈ {charge, adjustment}`, with `e.reason ∈ {pass, adhoc, guest, club_fee, manual}` (⚑5: not `opening_balance`);
- `itemize(rows)` gives `e` the status **`paid`** (not `partly_paid`, `unpaid` or `reversed`).

Its **receiptable amount** is `e.amountSek − nonCashCoverSek(rows, e.id)`. `nonCashCoverSek` is a new function in `src/domain/ledger/itemize.ts` that uses the same FIFO cursor as `waiverCoverSek` (which stays unchanged). **Only rows with `kind = "payment"` are cash.** Waivers, partial reversals (any reason, including `revocation`), negative manual adjustments and negative `opening_balance` rows are all non-cash, because a receipt is proof of money received.
- If the receiptable amount is `0`, the entry is excluded (not paid in cash).
- If it is between `0` and `amountSek`, the entry is included at the reduced amount and gets its own line (§4.4).

The entry is **available** if it is a candidate *and* has no active `receipt_entry` row. Candidates that are already on an active receipt are counted in `alreadyOnReceipts` for the info line.

### 4.2 Paid-at instant (new function `paidAt(rows, chargeId): number | null`)
`paidAt = max(charge.createdAt, createdAt of the credit row that supplied the last **cash** kronor allocated to the charge)`. It uses the same FIFO walk as `itemize` and `waiverCoverSek`, sharing `sortedLiveRows`, and returns `null` unless the charge status is `paid`. Money paid in advance counts when the charge is created, so a session created in January 2027 and covered by a December 2026 payment has its paidAt in January 2027 (D14).

### 4.3 Period attribution
Each candidate charge resolves to a `{ termId | null, clubYear, paidYear }`:

| Charge reason | Term (for `term` and `club_year` statements) |
|---|---|
| `adhoc`, `guest` | `event.seriesId → series.termId`. For a one-off event with no series: the term whose `startsOn ≤ stockholmDate(event.startsAt) ≤ endsOn`. |
| `pass` | `pass.seriesId → series.termId` |
| `club_fee` | The term with `club_fee.clubYear` and `club_fee.season`. If none exists, `termId = null`. |
| `manual` | The term containing `stockholmDate(e.createdAt)` |

- `clubYear` = `term.clubYear` via `resolveTermSeasonAndYear` in `src/domain/club-fee.ts`. When `termId` is null it comes from `club_fee.clubYear` or from `inferClubYearFromDate(the charge's date)`.
- `paidYear` = the Stockholm calendar year of `paidAt` (`localParts` in `src/domain/stockholm.ts`).
- A charge with `termId = null` appears on no term statement, but does appear on club-year and calendar-year statements.

Period membership:
- `term:T` → `termId === T`
- `club_year:Y` → `clubYear === Y`
- `calendar_year:Y` → `paidYear === Y`

### 4.4 Grouping into lines (`buildLines`)
1. **Group key**:
   - pass/adhoc/guest → `("term", termId)`;
   - club_fee → `("club_fee", clubYear, season)`;
   - manual → `("manual", entryId)` (never merged);
   - charges with no term → `("term", null)`.
2. Within a group, **split by unit amount**: each distinct receiptable amount becomes one line, `{ unitPriceSek: amount, quantity: count, sumSek: amount × count }`.
3. Default descriptions in Swedish (D18 lets the issuer edit them):
   - Term group: `Terminsavgift för badmintonspel, {termLabel}` (⚑6). `termLabel` is `Hösttermin YYYY` / `Vårtermin YYYY` from season and the year of `startsOn`, or `term.name` when the season is null. For no term: `Badmintonspel`.
   - Club fee: `Medlemsavgift, {Hösttermin|Vårtermin} {YYYY}`
   - Manual: the entry `note`, trimmed and cut to 120 characters, or `Övrig avgift` if the note is blank.
4. Sort lines: club fees first, then term groups by term start date, then manual entries by `createdAt`. Within a group, sort by unit price descending.
5. `total = Σ sumSek`, which must equal `Σ receiptable amounts`. Assert this and throw `receipt_total_mismatch` if it fails.

### 4.5 Period labels (Swedish, frozen)
- Term: `termLabel`
- Club year Y: `Verksamhetsår Y/YY+1` (e.g. `Verksamhetsår 2026/27`)
- Calendar year: `Kalenderår YYYY`

### 4.6 Validation helpers
- **Personnummer**: optional. Accept `YYYYMMDD-XXXX`, `YYYYMMDDXXXX`, `YYMMDD-XXXX` and `YYMMDD+XXXX` (the `+` means the person is over 100). Valid date and Luhn check on the 10 digits. **Normalise** to `YYYYMMDD-XXXX`, using the century rule against the issue year from `Clock`. Samordningsnummer (day + 60) is accepted. Errors: `personnummer_invalid`.
- **Payer name**: 1–80 characters after trimming. **Address**: 0–160 characters, may contain newlines, at most 3 lines. **Line description**: 1–120 characters.
- **Number**: `formatReceiptNumber(year, seq)` → `${year}${pad4(seq)}`. Throws `receipt_sequence_exhausted` if `seq > 9999`.
- **Preview hash**: `sha256` of a canonical JSON of the sorted `[entryId, receiptableSek]` pairs plus `periodKind:periodKey`. It detects data that changed between preview and issue.

### 4.7 Needs-review derivation (`reviewState`)
For an **active** receipt, recompute each linked entry's current receiptable amount (cash only, §4.1) from today's ledger rows.
- The receipt **needs review** if any linked entry is now `reversed`, not `paid`, or has a receiptable amount below its stored `receipt_entry.amount_sek`.
- `stateHash` = sha256 of the sorted `[entryId, currentStatus, currentReceiptableSek]` values.
- If `review_ack_hash === stateHash`, the receipt is **acknowledged** (not flagged). It is flagged again if the ledger changes again.

The flag is derived at read time, so there are **no hooks in ledger code**.

---

## 5. Shared types (`src/domain/receipts/types.ts`, S12.0 writes, everyone imports)

```ts
export type ReceiptPeriodKind = "term" | "club_year" | "calendar_year";
export interface ReceiptPeriodRef { kind: ReceiptPeriodKind; key: string }      // key: termId | "2026" | "2027"
export interface ReceiptLine { description: string; unitPriceSek: number; quantity: number; sumSek: number }
export interface ReceiptRecipient { orgName: string; orgNr: string; addressLine1: string; addressLine2: string; email: string; reference: string }
export type ReceiptStatus = "active" | "replaced" | "voided";

/** Everything needed to draw the PDF. Frozen at issue. */
export interface ReceiptSnapshot {
  id: string;
  number: string;                 // "20270001"
  issuedOn: string;               // "YYYY-MM-DD", Stockholm date of issued_at
  periodLabel: string;            // Swedish
  payer: { name: string; address: string | null; personnummer: string | null };
  recipient: ReceiptRecipient;
  lines: ReceiptLine[];
  totalSek: number;
  layoutVersion: number;
  status: "active";               // ⚑4: only active receipts are ever drawn
}

export interface ReceiptListItem {
  id: string; number: string; periodLabel: string; periodKind: ReceiptPeriodKind;
  issuedOn: string; totalSek: number; status: ReceiptStatus; needsReview: boolean;
  memberId: string; memberName: string;  // admin lists; members see only their own
  replacedById: string | null; replacedByNumber: string | null;  // set when status = "replaced"
  voidReason: string | null;                                     // set when status = "voided"
}

/** Admin read-only view of any receipt, including non-active ones. Never passed to the PDF engine. */
export interface AdminReceiptView extends Omit<ReceiptSnapshot, "status"> {
  status: ReceiptStatus;
  memberId: string; memberName: string; issuedByName: string;
  replacedById: string | null; replacedByNumber: string | null; voidReason: string | null;
  needsReview: boolean; stateHash: string | null;
  reviewDetail: { entryId: string; label: string; was: string; now: string }[];
}

export interface ReceiptPeriodOption {
  ref: ReceiptPeriodRef; label: string;          // UI label in English: "Spring 2027", "Club Year 2026/27", "2027"
  availableCount: number; availableSek: number;
  alreadyOnReceipts: { number: string; count: number }[];
  excluded: { unpaidCount: number; unpaidSek: number; partlyPaidCount: number };
}

export interface ReceiptPreview {
  ref: ReceiptPeriodRef; periodLabel: string;     // Swedish
  lines: ReceiptLine[]; totalSek: number; previewHash: string;
  alreadyOnReceipts: { number: string; count: number }[];
  excluded: ReceiptPeriodOption["excluded"];
  payerDefaults: { name: string };                // member.displayName
}
```

---

## 6. API (story S12.5, `src/worker/receipts/`)

Every route is under `/api/v1`, needs `FLAG_RECEIPTS` and `FLAG_MONEY` (otherwise 404), and mounts `contextMiddleware()` on its own paths only.
- Member routes use `requireGuard("member", { allowInactive: true })`, because exited members keep access.
- Admin routes use the `admin` guard.
- Every POST needs an `Idempotency-Key` and uses the existing `idempotent` middleware.
- Another member's receipt returns **404** (not 403), so receipt ids can't be probed.

| Method + path | Guard | Body / query | Returns | Errors |
|---|---|---|---|---|
| `GET /me/receipts` | member | — | `{ receipts: ReceiptListItem[] }` (active first, then replaced/voided; newest first) | — |
| `GET /me/receipts/periods` | member | — | `{ periods: ReceiptPeriodOption[] }`: every term/club year/calendar year that has ≥1 candidate charge, newest first, within the last 3 years | — |
| `GET /me/receipts/preview?kind=&key=` | member | — | `ReceiptPreview` | 400 `invalid_period`, 409 `nothing_to_receipt` |
| `POST /me/receipts` | member + key | `{ kind, key, previewHash, payer: { name, address?, personnummer? }, lineDescriptions: string[] }` | 201 `ReceiptSnapshot` | 409 `preview_stale` (hash differs: re-preview), 409 `nothing_to_receipt`, 409 `receipt_details_missing`, 400 `personnummer_invalid` / `invalid_payer` / `invalid_lines` (length ≠ preview line count or a text out of bounds) |
| `GET /me/receipts/:id` | member | — | `ReceiptSnapshot` (active only) | 404; **410 `receipt_not_active`** with body `{ status, replacedById, replacedByNumber, voidReason }` and **no** lines, payer or recipient (⚑4) |
| `POST /me/receipts/:id/reissue` | member + key | `{ payer, lineDescriptions }` | 201 new `ReceiptSnapshot` | 409 `not_active`, 404 |
| `GET /admin/receipts?status=&q=&kind=&key=` | admin | `status ∈ all,active,needs_review,replaced,voided`; `q` matches number or member name | `{ receipts: ReceiptListItem[], needsReviewCount }` | — |
| `GET /admin/receipts/:id` | admin | — | `AdminReceiptView` (any status; on-screen view only, the client never draws a PDF from it when status ≠ active) | 404 |
| `GET /admin/members/:memberId/receipts/periods` | admin | — | as the member route | 404 member |
| `GET /admin/members/:memberId/receipts/preview?kind=&key=` | admin | — | `ReceiptPreview` | as above |
| `POST /admin/members/:memberId/receipts` | admin + key | as `POST /me/receipts` | 201 `ReceiptSnapshot`; the member gets an inbox item (below) | as above |
| `POST /admin/receipts/:id/reissue` | admin + key | `{ payer, lineDescriptions }` | 201 | 409 `not_active` |
| `POST /admin/receipts/:id/void` | admin + key | `{ reason }` (1–500) | 200 `{ status: "voided" }` | 409 `not_active` |
| `POST /admin/receipts/:id/keep` | admin + key | `{ stateHash }` | 200 `{ needsReview: false }` | 409 `review_state_changed` (hash no longer current) |

### 6.1 Issue transaction (the core; must be exactly this order)
1. Load the member's ledger rows, plus the term/series/event/pass/club_fee rows needed for §4.3, in **one** short read.
2. Compute the available entries for the period, the lines and the `previewHash` (domain).
   - If `previewHash ≠ body.previewHash` → 409 `preview_stale`.
   - If there are no entries → 409 `nothing_to_receipt`.
3. Apply `lineDescriptions[i]` to `lines[i].description`. Amounts always come from the server.
4. `BEGIN`. Run `INSERT INTO receipt_number_seq(year) VALUES ($y) ON CONFLICT DO NOTHING`, then `SELECT … FOR UPDATE`, then `UPDATE last_seq = last_seq + 1 RETURNING last_seq`. Here `y` is the Stockholm year from `Clock`.
5. Insert the `receipt` row, with recipient from club settings (409 `receipt_details_missing` if `orgName` or `orgNr` is blank) and `issued_by` = actor. Then insert the `receipt_entry` rows with `active = true`.
6. A unique violation on `receipt_entry_one_active` means a concurrent issue took an entry: `ROLLBACK` → 409 `preview_stale`. The sequence increment rolls back too, so the numbers stay gap-free.
7. Write an audit row `receipt.issue` (and `receipt.reissue`, `receipt.void` or `receipt.keep` for the other actions). Do not put personnummer in the audit.
8. For admin-issued receipts where actor ≠ member: `createNotifyPort(...).notify({ memberId, category: "payment_status", title: "Receipt {number} Ready", body: "Your receipt for {UI period label} is ready in Money.", link: "/money/receipts", push: false, idempotencyKey: "receipt-ready:{receiptId}" })`.
9. `COMMIT`. Keep the transaction short (Hyperdrive allows only 2 connections), with no network calls inside it.

**Reissue** does the same in one transaction:
- Lock the old receipt (`FOR UPDATE`); it must be `active`.
- Set it to `replaced` and its entries to `active=false`.
- Insert the new receipt with the **same entries and amounts** (no new charges are added; new paid items need a new statement), `replaces_receipt_id = old.id`, a new number, the new payer and the new descriptions.

**Void** locks the receipt, sets it to `voided` with the reason, sets its entries to `active=false`, and audits.

**Account deletion (⚑1):** the receipts module adds nothing to the erasure flow. A test proves that erasing a member leaves all their `receipt` and `receipt_entry` rows byte-identical. The `receipt.member_id` foreign key stays valid, because erasure pseudonymises the member row and does not delete it.

**Data export (⚑1):** `GET /me/export` (`src/worker/privacy/export.ts`) gains a `receipts` array. It holds every receipt of the member in any status, with all stored fields except `idempotency_key`.
- **Why, with the screen hidden:** `privacy.db.test.ts` classifies every table in `db/schema/` and fails CI for an unclassified table, or for a "non-personal" one that has a `memberId` column. `receipt` is in `EXPORT_TABLE_SPEC` as `{ exportKey: "receipts", excludedColumns: ["issuedBy", "statusChangedBy", "reviewAckBy", "idempotencyKey"] }`, and `receipt_entry` and `receipt_number_seq` are in `NON_PII_TABLES`. Done in S12.0.
- Do **not** change `FLAG_PRIVACY`, the privacy screen, or `erasure.ts`.

### 6.2 Notify contract change (S12.0)
Add an optional `push?: boolean` (default `true`) to `NotifyInput` in `src/worker/notifications/notify.ts`. When it is `false`, write the inbox row and **never** queue `outbound_push`. Add a unit test.

---

## 7. PDF specification (story S12.3, `src/app/lib/receipt-pdf/`)

### 7.1 Engine & assets
- `pdf-lib` + `@pdf-lib/fontkit` are **dynamically imported** (`await import(...)`) only when a PDF is needed, so they never land in the first-load bundle. Budget: the lazy chunk is ≤ 350 KB gzip, measured with `scripts/qa/bundle-report.ts`.
- Fonts: **Source Sans 3** Regular + Bold, TTF, SIL OFL 1.1, embedded with `subset: true`. Commit them to `public/receipts/v1/fonts/` with their `OFL.txt`. Use Bold for "KVITTO" (in place of Penumbra) and SemiBold or Bold for labels (in place of Matteo). The glyphs must cover `å ä ö Å Ä Ö é À °`.
- Logo: copy `kvittoMaker/assets/logo.png` to `public/receipts/v1/logo.png`, resized to 576 px wide (≤ 80 KB). On macOS: `sips -Z 576`. The image is drawn 144 pt wide.
- Every asset path includes the layout version (`/receipts/v{N}/...`), so a later version can never overwrite an asset an older version uses (§7.5).
- Assets are fetched at runtime with `fetch('/receipts/...')` and cached in memory for the session. The service worker must **not** precache them (check `src/sw/`; S12.3 adds an exclusion only if needed, through the integrator).

### 7.2 API
```ts
// CURRENT_LAYOUT_VERSION lives in src/domain/receipts/layout-version.ts (created by S12.0). The server stamps it onto
// new receipts; this module re-exports it and layouts/index.ts must have an entry for it (tested).
export async function drawReceiptPdf(s: ReceiptSnapshot): Promise<Uint8Array>; // dispatches on s.layoutVersion; throws `receipt_not_active` if s.status !== "active" and `unknown_layout_version` for a version it doesn't have
export function receiptFilename(s: ReceiptSnapshot): string;   // "kvitto-20270001-Anna-Andersson.pdf" (port sanitizeForFilename from kvittoMaker/lib/filename.ts)
export async function savePdf(bytes: Uint8Array, filename: string): Promise<"shared" | "downloaded" | "cancelled">;
export async function zipPdfs(files: { name: string; bytes: Uint8Array }[]): Promise<Uint8Array>; // fflate zipSync, level 0
```

### 7.3 Layout (port `kvittoMaker/lib/receiptHtml.ts` exactly; units are PDF points)
- A4 is 595.28 × 841.89 pt with **72 pt margins** on all sides, so the content width is 451.28 pt. Body text is 10 pt (KvittoMaker's 12 px is about 9 pt; use 10 for readability on phones), black, line height 1.35.
- **Header row**: the logo at top-left, 144 pt wide. On the right, `KVITTO` at 24 pt Bold, right-aligned. Under it, right-aligned: `N°: {number}`, then `Datum: {formatDateSwedish(issuedOn)}` (⚑2), then `Avser: {periodLabel}` (⚑3).
- **Parties**, 20 pt below the taller of logo and header:
  - Left column (50%): `Betalare` in Bold, then the name, then each address line, then `Personnummer: …` if set.
  - Right column, right-aligned: `Betalningsmottagare` in Bold, then `orgName`, `Org.nr: …`, `addressLine1`, `addressLine2`, `E-post: …`, `Vår referens: …`.
- **Table**, 20 pt below the parties:
  - Columns: Beskrivning 55% left, À pris 15% right, Antal 12% right, Summa 18% right.
  - The header row is Bold with a 1.5 pt black rule under it. Each row has 6 pt vertical padding and a 0.5 pt `#CCCCCC` rule under it.
  - Descriptions **word-wrap** within their column (measure with `font.widthOfTextAtSize`); a row grows to fit.
- **Totals**, 30 pt below the table, in a block covering the right 80% of the width:
  - `Totalt exkl moms` (`#555555`) … `{total}`, with a 0.5 pt `#DDDDDD` rule.
  - `Moms    0%` with `Momsbefriad verksamhet enligt mervärdesskattelagen (ML)` under it at 8.5 pt … `0,00 kr`, with a rule.
  - Final row: the **Betald chevron** on the left. It is the path `M0 0 H102 L118 16 L102 32 H0 Z` scaled 1:1 in points, filled `#4CAF50`, with `Betald` in white Bold 11 pt centred at x=52. On the right: `Summa  {total}` in Bold 12 pt.
- **Pagination**: if the next table row would cross `pageHeight − 72 − totalsHeight`, start a new page and repeat the table header row. The totals always sit on the last page. Footer on every page when the page count is > 1: `Sida n av N` at 8 pt, centred at 36 pt from the bottom.
- Money is `formatCurrency` and dates are `formatDateSwedish`, ported verbatim from `kvittoMaker/lib/formatters.ts` into `src/domain/receipts/format.ts` (S12.1). All Swedish strings live in `src/domain/receipts/strings.ts` (S12.1), ported from `kvittoMaker/lib/strings.ts` **minus** `RECIPIENT`, which now comes from settings.
- **Determinism**: set `setTitle("Kvitto {number}")`, `setAuthor(orgName)`, `setProducer("BOLT HQ")`, `setCreator("BOLT HQ")`, and `setCreationDate`/`setModificationDate` to `issuedOn` at 12:00Z. Call `save({ useObjectStreams: false })`. Same snapshot means **byte-identical output** (tested).

### 7.4 Saving on phones (`savePdf`) — the real cross-device risk
Drawing the PDF is pure JavaScript and works the same on every modern browser (iOS ≥ 15, Android Chrome ≥ 90). Handing the file to the user is what differs between platforms:
1. If `navigator.canShare?.({ files: [file] })` is true **and** the device is touch-primary (`matchMedia('(pointer: coarse)')`), call `navigator.share({ files: [file], title })`. This opens the native share sheet: Save to Files, Mail, WhatsApp, Drive. `AbortError` → `"cancelled"`.
2. Otherwise, use a Blob URL and a temporary `<a download>`, click it, and revoke the URL after 30 s.
3. **Never** call `window.open(blobUrl)` in an iOS standalone PWA: it opens a viewer with no way back.
4. **The user-gesture trap:** iOS rejects `navigator.share` if too much async work happens between the tap and the call. The UI therefore **pre-generates** the PDF when the receipt sheet opens, shows the button as `Preparing…` (disabled) until the bytes are ready, and calls `savePdf` *synchronously* inside the tap handler with the ready bytes. S12.4/S12.6 must follow this; S12.3 exports a `usePreparedPdf(snapshot)` hook that returns `{ status: "preparing"|"ready"|"error", bytes, filename, retry }`.

### 7.5 Layout versions (D22): old receipts must always redraw identically
Receipts are kept for 7 years and redrawn on every download, so code changes must never alter an issued receipt.
- **Folder layout:**
  - `src/app/lib/receipt-pdf/layouts/v1.ts` holds the complete drawing code for version 1;
  - `layouts/index.ts` maps `layoutVersion` to the drawing function;
  - shared helpers (`savePdf`, `zipPdfs`, filename) live outside `layouts/`.
- **A released layout file is frozen.** Any visual change, including fonts, spacing, wording, logo or a pdf-lib upgrade that changes output, goes into a new file `layouts/v2.ts` with new assets under `public/receipts/v2/`. After that, `CURRENT_LAYOUT_VERSION` is bumped. Old versions stay in the code forever.
- **Reference PDFs:** every version has committed golden files under `src/app/lib/receipt-pdf/golden/v{N}/` (`one-line.pdf`, `six-lines.pdf`, `forty-lines.pdf`), drawn from fixed snapshot fixtures. A test redraws each fixture and requires **byte equality** with the golden file. The only way to update a golden file is to add a new layout version; the test file says so in a comment.
- **Bug fix exception:** if v1 has a real defect (e.g. wrong total), fix it in v2. Never patch v1. Agents must stop and ask the integrator first.
- **Dependency pin:** `pdf-lib` and `@pdf-lib/fontkit` stay on exact versions (`--save-exact`). Any upgrade PR must keep every golden test green, or ship as a new layout version.

---

## 8. UI & UX specification

General: follow `PWA_UI_Rules.md`. The UI is English (Title Case for headings, buttons and labels; sentence case for helper text); the PDF is Swedish. Money uses `tabular-nums`, receipt numbers use `font-mono`.

### 8.1 Member

**A. `/money` change.** Today there are 2 paired nav cards (Claims, Passes). A third breaks the paired-button rule, so replace the cards with one **inset `GroupedList`** under the section subheader `MORE`:
- rows `Payment Claims`, `Season Passes`, `Receipts`, each with a 32×32 tinted icon square and a chevron;
- the Receipts row shows a glanceable `{n} ready` pill (amber) when any period has `availableCount > 0`;
- the Receipts row is hidden when `FLAG_RECEIPTS` is off.

**B. `/money/receipts`** (pushed route, back button `< Money`, title `Receipts`), sections in order with `space-y-6`:

1. **`GET A RECEIPT`**
   - Segmented control (3 chips, 44 px): `Term` · `Club Year` · `Calendar Year`. Default: `Calendar Year` if any period has items available, otherwise `Term`.
   - `GroupedList` of `ReceiptPeriodOption`s for the chosen kind. Each row shows:
     - title = `label` (e.g. `Spring 2027`);
     - subtitle = `{availableCount} items · {availableSek} kr ready`, or `Already on receipt 20270004` when nothing is available but `alreadyOnReceipts` is non-empty;
     - a chevron when the row is tappable.
   - Rows with nothing available are not tappable and use muted text.
   - Below the list, when `unpaidCount + partlyPaidCount > 0`, show a compact info card (amber-50, `Info` icon): `2 items aren't fully paid yet, so they can't go on a receipt.` (singular: `1 item isn't fully paid yet, so it can't go on a receipt.`), with an `Open Money ›` link (orange-700 text, no underline). No kronor amount is shown. All counts on these screens are pluralised properly.
   - Empty state (no periods at all): compact card with a `Receipt` icon: `No paid items yet`.
2. **`YOUR RECEIPTS`**
   - Active receipts as a `GroupedList`. Each row: number (mono, semibold), `periodLabel` translated for the UI (e.g. `Spring 2027`), `Issued Dec 17, 2026`, the total on the right, and an amber `Needs Review` pill if flagged. Tap → Receipt sheet.
   - Empty state: `No receipts yet`.
   - `DisclosureSection` `Past Receipts (N)`, closed by default. These rows are **status only, with no download** (⚑4):
     - Replaced: number (mono, muted), slate `Replaced` pill, subtitle `Replaced by 20270009`. Tapping the row opens the Receipt sheet for the **new** receipt.
     - Voided: number (mono, muted), red `Voided` pill, subtitle `Voided: {reason}`. The row is not tappable and has no chevron.

**C. Issue sheet** (`BottomSheet`, `max-h-[85dvh]`, sticky footer). Title `Receipt for {label}`.
- **`ITEMS`**: one white card per line. Each has a text input for the description (16 px, maxLength 120, with a counter when > 100), and under it a read-only `120 kr × 9 = 1 080 kr` (tabular-nums). Below the cards: a total row `Total 1 230 kr` (bold).
- If `alreadyOnReceipts` is non-empty: muted text `3 items are already on receipt 20270004 and aren't included.`
- **`PAYER`**:
  - `Name` (required, prefilled `payerDefaults.name`).
  - `Address` (optional textarea, 3 rows, placeholder `Street, postcode and town`).
  - `Personnummer` (optional, `inputMode="numeric"`, placeholder `YYYYMMDD-XXXX`; validated on blur with the S12.1 helper; inline error `Check the personnummer`).
  - Toggle `Remember on This Device` (default on), subtitle `Address and personnummer stay on this phone only.`
- Helper (sentence case, muted): `Once issued, these items can't go on another receipt. You can fix details later by reissuing.`
- Sticky footer: primary `Issue Receipt` (shows a spinner while busy). Errors:
  - `preview_stale` → toast `Your payments changed. We've refreshed the receipt.` and re-fetch the preview (the sheet stays open and keeps the typed payer fields);
  - other errors → inline error banner with `Try Again`.
- On success, the sheet content swaps to the Receipt sheet (D) for the new receipt.
- localStorage key `bcq.receipt-payer.v1` = `{ address, personnummer }`, written on success when the toggle is on and cleared when it is off. It is **also cleared on sign-out** (S12.6 adds the call in `SignOutPage` through the integrator; listed in Owns).

**D. Receipt sheet** (`BottomSheet`). Header: `Receipt 20270004` (mono number) plus a period/status pill. Body:
- a summary card with Issued date, Payer name, a `Personnummer ending ••34` style mask, the lines (description · sum) and the total;
- a primary button: `Save PDF` on touch devices, `Download PDF` on desktop, using `usePreparedPdf`. It shows `Preparing…` until the bytes are ready. On success: toast `Saved` (download) or nothing (share sheet).
- tonal `Fix Details` (active receipts only) → the Issue sheet in **reissue mode**, titled `Fix Receipt {number}`. It shows the same lines (descriptions editable), payer fields prefilled from the snapshot, the footer button `Reissue Receipt`, and only the helper `You'll get a new receipt number. The old one is marked as replaced.` (the issue-mode helper isn't shown).
- PDF error state: an inline banner `Couldn't prepare the PDF` with a tonal `Try Again`. Save stays disabled.
- English period labels on list rows and sheet titles come from the UI kit's `periodLabelForUi()`: `Vårtermin 2027` → `Spring 2027`, `Hösttermin 2026` → `Fall 2026`, `Verksamhetsår 2026/27` → `Club Year 2026/27`, `Kalenderår 2027` → `2027`, anything else unchanged.
- The Receipt sheet only ever opens for **active** receipts. If `GET /me/receipts/:id` returns 410 (e.g. an admin voided it while the list was open), the sheet closes, a toast reads `This receipt is no longer valid.` and the list refreshes.

### 8.2 Admin

**E. Entry points.**
- On `/admin/money` (`AdminBalances.tsx`), add a navigation row `Receipts` next to Claims / Club Fees, with a red-50 `{needsReviewCount}` pill when > 0.
- On `/admin/money/members/:id` (`AdminMemberLedger.tsx`), add a tonal `Receipt` button (`Receipt` icon) to the existing actions grid. It opens a sheet with that member's period list (same component as B.1). Choosing a period opens the Issue sheet for that member, with an empty payer address/personnummer that is **not** read from this device's localStorage.

**F. `/admin/money/receipts` register** (back button `< Money`, title `Receipts`; header action `+ Bulk` on screens ≥ 768 px; on mobile, a grouped row `Bulk Issue · Open on a computer` that does not navigate, same as Bulk Actions).
- Filter chips: `Needs Review (n)` · `Active` · `Replaced` · `Voided` · `All`. Default is `Needs Review` when n > 0, otherwise `Active`.
- Search input `Search name or number` (16 px).
- List rows: number (mono), member name, period, total, status pill. Sorted with needs-review first, then newest.
- Tap → **Admin receipt sheet**: as D, plus `Issued by {name}`. For **replaced or voided** receipts, the sheet shows the full read-only content (payer, lines, total) under a muted banner, either `Replaced by 20270009` (tappable, opens that receipt) or `Voided by {name} on {date}: {reason}`. It has **no** Save/Download button, no Fix Details and no overflow menu (⚑4).
  - When flagged, an amber card `Payments changed since issue`, listing `reviewDetail` (`Pass Spring 2027: was 1 200 kr paid, now reversed`), with two buttons: tonal `Keep As Is` (sends `stateHash`) and soft-red `Void`.
  - The `⋯` overflow → ActionSheet with `Fix Details` and, below a divider, `Void Receipt` (soft red).
  - Void → `ConfirmDialog` titled `Void receipt 20270004?`, with a required reason textarea and a solid red `Void Receipt` button.

**G. `/admin/money/receipts/bulk`** (desktop only, using `useWideScreen`; below 768 px it shows `Open on a Computer` with a Copy Link button, exactly like `/admin/bulk`). It is a stepper:
1. **Period**: kind chips + a period select, listing periods across all members.
2. **Payer details (optional)**: upload or paste a CSV with columns `email,address,personnummer` (header names follow the Bulk Actions rules: ignore case, spaces, `_` and `-`). Parse with `src/app/routes/admin/bulk/csv.ts` (import only, no edits). Errors: unknown email, invalid personnummer, duplicate email, more than 500 rows. A row may leave address/personnummer blank.
3. **Review** table with columns Member · Items · Total · Payer Details (`From CSV` / `Name only`) · Status (`Ready` / `Nothing to Receipt` / `Already Receipted` / `Error`). Rows that are not Ready are excluded. The CTA is disabled while any CSV row has an error.
4. **Issue**: primary `Issue {n} Receipts` → `ConfirmDialog`. Then **sequential** `POST /admin/members/:id/receipts` calls, each with key `bulk-receipt:{kind}:{key}:{memberId}`, so re-running a file never issues twice (replays come back via `Idempotent-Replayed`). Show progress `Issuing 12 of 31`.
5. **Results**: counts Issued / Failed, `Retry Failed`, and a primary `Download ZIP`. It draws every issued snapshot (fonts loaded once), zips them with `zipPdfs`, and names the file `kvitton-{periodSlug}.zip` (e.g. `kvitton-vartermin-2027.zip`), with files named by `receiptFilename`.

### 8.3 Real-device QA matrix (H4; S12.9 adds these rows to `docs/LAUNCH.md`)
| Check | iPhone Safari | iPhone PWA | Android Chrome | Android PWA |
|---|---|---|---|---|
| Issue → `Save PDF` opens the share sheet; Save to Files works; the PDF opens in Files with logo, å ä ö, chevron and correct totals | | | | |
| Share to WhatsApp and Mail attaches the PDF | | | | |
| A 40-line receipt paginates with `Sida 1 av 2` | | | | |
| `Preparing…` → ready in < 2 s on a mid-range phone | | | | |
| Back from the share sheet returns to the app (PWA not stranded) | | | | |
| Remembered address prefills on a second issue; cleared after sign-out | | | | |
| A voided receipt shows as a status row with no Save button; a replaced one opens the new receipt | | | | |

---

## 9. Stories (epic S12 — Receipts)

These are pasted into `docs/STORIES.md` by S12.0 in this exact form so `check-owns.sh` can read them.

```
W0  S12.0 contract (integrator)
W1  S12.1 domain · S12.2 settings · S12.3 PDF engine · S12.4 receipt UI kit
W2  S12.5 worker API
W3  S12.6 member screens · S12.7 admin register & issue-for-member
W4  S12.8 bulk ZIP (stacks on S12.7)
W5  S12.9 E2E, docs, device QA
```
Critical path: S12.0 → S12.1 → S12.5 → S12.7 → S12.8 → S12.9.

Model tiering (orchestrator guidance):
- **S12.1 and S12.5** hold the money correctness and concurrency risk. Run them on a **high-capability model**, and review each with a second high-effort reviewer.
- S12.2, S12.4, S12.6, S12.8 and S12.9 run on a standard tier.
- S12.3 runs on a standard tier, followed by a human visual check (H3).

### S12.0 Receipts contract — integrator · S
- **Owns:** `db/migrations/0013_receipts.sql`, `db/migrations/meta/`, `db/schema/receipts.ts`, `db/schema/club.ts`, `db/schema/index.ts`, `drizzle.config.ts`, `src/domain/receipts/types.ts`, `src/domain/receipts/layout-version.ts`, `src/worker/notifications/notify.ts`, `src/worker/notifications/notify.db.test.ts`, `src/worker/core/db/receipts-migration.db.test.ts`, `src/worker/privacy/export.ts`, `src/worker/privacy/privacy.db.test.ts`, `wrangler.jsonc`, `worker-configuration.d.ts`, `docs/STORIES.md`, `docs/INDEX.md`, `docs/plans/`
- **Depends on:** nothing.
- **Tests first:**
  - the migration applies as part of the full chain;
  - a second active `receipt_entry` for the same ledger entry violates the unique index, and making the first one inactive frees it;
  - `notify({ push: false })` writes an inbox row, skips the policy chain and queues no `outbound_push`;
  - the export includes receipts, without admin actor columns or the idempotency key;
  - erasing a member leaves their receipts byte-identical;
  - `check-migrations.sh` passes.
- Do:
  - add §3, §5, §6.2, `layout-version.ts` (`export const CURRENT_LAYOUT_VERSION = 1;`), and `FLAG_RECEIPTS` set to `"off"` in both production and preview (⚑7);
  - register `receipt` for export and `receipt_entry` / `receipt_number_seq` as non-personal in the privacy test, and add receipts to `export.ts` (§6.1);
  - paste §9 into STORIES, and §1 + §1.1 into DECISIONS (⚑1 cites Bokföringslagen and GDPR Art. 17(3)(b));
  - create `docs/areas/receipts.md` (a skeleton linking this plan) and add an INDEX row.

### chore/pdf-deps — integrator · XS (not a story branch, so no Owns check)
- Changes **only** `package.json` and `package-lock.json`: `npm install --save-exact pdf-lib@1.17.1 @pdf-lib/fontkit@1.1.1 fflate@0.8.4`.
- Never run `npm ci` locally; it wipes `node_modules`.
- The `resolved` URLs in `package-lock.json` must work for Cloudflare Workers Builds and GitHub CI. If CI can't reach the PayPal registry, regenerate those entries against `registry.npmjs.org` (same versions) before merging.
- pdf-lib's last release was in 2022. It is stable and has few dependencies, which is acceptable.
- Blocked on gate H1.

### S12.1 Receipts domain — pure · M · high tier
- **Owns:** `src/domain/receipts/` (except `types.ts`), `src/domain/ledger/itemize.ts`, `src/domain/ledger/itemize.test.ts`
- **Depends on:** S12.0.
- **Tests first:**
  1. `paidAt`: a single payment covering several charges; a partial payment followed by a top-up (paidAt = the top-up's createdAt); a waiver-only cover gives a receiptable amount of 0; prepaid credit (paid 2026-12-28, charge created in January 2027) lands in 2027; a December charge paid in January lands in January's year;
  2. receiptable = amount − non-cash cover: a partly waived charge, and a revoked pass (waiver plus partial `revocation` reversal) giving 0;
  3. reversed and `opening_balance` entries are excluded;
  4. period attribution for each reason in the §4.3 table, including a one-off event without a series and a club fee with no matching term;
  5. calendar-year boundary: a payment at `2026-12-31T22:30Z` (23:30 Stockholm) → 2026, and at `2026-12-31T23:30Z` (00:30 on Jan 1) → 2027;
  6. grouping: 9×120 adhoc + 2×120 guest + 1×1200 pass in Spring 2027 → 2 lines `Terminsavgift för badmintonspel, Vårtermin 2027` (1200×1, 120×11); club fee first; manual note used, and truncated at 120;
  7. total equals the sum of receiptable amounts (property test over 200 random ledgers using the existing fuzz seed helper, if present);
  8. personnummer: valid and invalid Luhn, `YYMMDD+XXXX` century rule, samordningsnummer, normalisation;
  9. `formatReceiptNumber(2027, 1) === "20270001"`, and seq 10000 throws;
  10. `previewHash` is stable under input order and changes when an amount changes;
  11. `reviewState`: the flag appears after a reversal, clears with a matching ack hash, and reappears on a further change;
  12. ported `formatCurrency` / `formatDateSwedish` match KvittoMaker's outputs for `1490 → "1 490 kr"` and `"06 september 2025" → "06 September 2025"`.
- Do: §4 fully, plus `format.ts` and `strings.ts` (§7.3). Export `paidAt` from `itemize.ts` and reuse `sortedLiveRows`; **do not change** the behaviour of `itemize` or `waiverCoverSek` (their existing tests must stay green and unedited).

### S12.2 Receipt details in club settings · S
- **Owns:** `src/worker/settings/`, `src/app/routes/admin/settings/`
- **Depends on:** S12.0.
- **Tests first:** `GET /admin/settings` returns the `receipt` block with the seeded values; `PUT` validates (orgName 1–80, orgNr matching `^\d{6}-\d{4}$`, address lines 1–80, email format, reference 1–80); a non-admin gets 403; the UI section renders and saves.
- Do: add `receipt: ReceiptRecipient` to `ClubSettingsValue` and the defaults. Admin Settings page: a new card section `RECEIPT DETAILS` with 6 inputs (`Organisation Name`, `Org. Number`, `Address Line 1`, `Address Line 2`, `Email`, `Our Reference`) and helper text `Printed as the recipient on every new receipt. Existing receipts keep the details they were issued with.` The receipt block is **not** exposed in `GET /settings/public`.

### S12.3 Receipt PDF engine · M
- **Owns:** `src/app/lib/receipt-pdf/`, `public/receipts/`
- **Depends on:** S12.0, S12.1 (for `format.ts` and `strings.ts`) and `chore/pdf-deps`. With more than one parent it branches from main once all of them have merged (AGENTS.md rule 7).
- **Tests first (Vitest, node env, real pdf-lib):**
  1. drawing a fixture snapshot twice is byte-identical;
  2. extracted text (decompress with `useObjectStreams:false` and inflate the content streams, or use a tiny helper) contains `KVITTO`, `N°: 20270001`, `Betalningsmottagare`, `Momsbefriad verksamhet enligt mervärdesskattelagen (ML)`, `Vårtermin`, `Ö`;
  3. a 40-line fixture produces 2 pages and puts `Sida 2 av 2` on the last;
  4. golden files: each of the 3 v1 fixtures redraws byte-equal to `golden/v1/*.pdf` (§7.5); `drawReceiptPdf` throws `receipt_not_active` for a non-active snapshot and `unknown_layout_version` for version 99;
  5. `receiptFilename` sanitises (`"Åsa Ö/Berg"` → `kvitto-20270001-Åsa-ÖBerg.pdf`);
  6. `savePdf` chooses share vs. download according to mocked `navigator.canShare` / `matchMedia`, and maps `AbortError` → `"cancelled"`;
  7. `zipPdfs` round-trips through fflate `unzipSync`.
- Do: §7 including §7.5. Add a `README.md` in `src/app/lib/receipt-pdf/` covering the font licence, how to regenerate the logo, and the layout-freeze rule written for future contributors. The 3 golden PDFs are also the H3 visual sign-off samples.

### S12.4 Receipt UI kit (presentational, no fetching) · M
- **Owns:** `src/app/components/receipts/`
- **Depends on:** S12.0 (types). It can mock `usePreparedPdf` via props.
- **Components**, all prop-driven, with callbacks for actions:
  - `PeriodKindTabs`, `PeriodList` (B.1), `ExcludedNote`;
  - `ReceiptList` + `ReceiptRow` (B.2), `IssueReceiptSheet` (C, modes `issue | reissue`), `PayerFields`, `LineEditor`;
  - `ReceiptSheet` (D, with an `adminSlot` object `{ banner, headerAction, summaryExtra, review }` for F's extras), `StatusPill`, and `periodLabelForUi()`;
  - `useRememberedPayer()` (localStorage `bcq.receipt-payer.v1`, plus a `clearRememberedPayer()` export).
- **Tests first (Testing Library):** every copy string in §8.1 C–D appears exactly; Issue is disabled until the name is valid; an invalid personnummer shows `Check the personnummer`; a description over 120 characters is blocked; the remember toggle writes and clears storage; the reissue-mode helper text; the Save button is disabled with `Preparing…` while status is `preparing`; axe has no violations; touch targets are ≥ 44 px (class assertions per the existing UI tests).

### S12.5 Receipts worker API · L · high tier
- **Owns:** `src/worker/receipts/`
- **Depends on:** S12.1, S12.2.
- **Tests first (workers-pool against Postgres):**
  1. the authz matrix for every route × {member, other member, admin, inactive member, pending, signed out} (another member's receipt → 404);
  2. flags off → 404;
  3. the issue happy path, with snapshot fields equal to the preview;
  4. an idempotent replay returns the same receipt with no second number;
  5. `preview_stale` after a new payment lands between preview and issue;
  6. **20 concurrent issues** for 20 different members → numbers `20270001…20270020` contiguous, with no gaps or duplicates;
  7. **two concurrent issues** for the same member and period → exactly one succeeds and the other gets 409, with no number burned;
  8. year rollover by the Clock: issuing at 23:59 Stockholm on Dec 31 gives `2026xxxx`, and at 00:01 gives `20270001`;
  9. reissue: the old receipt becomes `replaced`, its entries go inactive, the new one has the same entries and a new number; reissuing a replaced receipt → 409;
  10. void frees the entries for a new statement;
  11. needs review: reverse a covered charge → flagged in the member and admin lists; `keep` with a stale hash → 409; with the current hash → cleared;
  12. an admin issuing for a member → one inbox row, **zero** `outbound_push` rows; a self-issue → no inbox row;
  13. `receipt_details_missing` when orgNr is blank;
  14. no personnummer appears in `audit_log`;
  15. already covered by S12.0 in `privacy.db.test.ts` (erasure keeps receipts unchanged; the export includes them). Don't duplicate it;
  16. receipt immutability: the service has no code path that updates `lines`, `total_sek`, `payer_*`, `number` or `layout_version` (static test over the module's SQL builders, like `production-wiring.test.ts`);
  17. `GET /me/receipts/:id` for a replaced or voided receipt returns 410 `receipt_not_active` whose body contains no `lines`, `payer` or `recipient`; `GET /admin/receipts/:id` returns the full `AdminReceiptView` for any status (⚑4);
  18. a new receipt's `layout_version` equals `CURRENT_LAYOUT_VERSION`, and reissue stamps the *current* version, not the old receipt's.
- Do: §6 exactly. Keep every transaction short; one ledger read per request.

### S12.6 Member receipts screens · M
- **Owns:** `src/app/routes/money/receipts/`, `src/app/routes/money/MoneyPage.tsx`, `src/app/routes/money/money.css`, `src/app/routes/money/money.test.tsx`, `src/app/routes/auth/SignOutPage.tsx`
- **Depends on:** S12.3, S12.4, S12.5. Gate H3 must pass before merge.
- **Tests first:** the `/money` GroupedList shows 3 rows and the Receipts row is hidden when the flag is off; `/money/receipts` loads periods and receipts; the issue flow (mocked API) ends on the Receipt sheet; `preview_stale` re-fetches and keeps the payer fields; reissue sends the new descriptions; Past Receipts rows have no Save button, a replaced row opens the new receipt and a voided row is not tappable; a 410 on open closes the sheet with `This receipt is no longer valid.`; offline shows the existing offline badge plus `Try Again` (follow #206 phase 1); sign-out clears `bcq.receipt-payer.v1`.
- Do: §8.1 A–D, using a `receiptsApi.ts` client in this folder, an `Idempotency-Key` per submit attempt (same pattern as `MemberClaimsPage`), and `usePreparedPdf` from S12.3.

### S12.7 Admin receipts register & issue-for-member · M
- **Owns:** `src/app/routes/admin/money/receipts/` (except `bulk/`), `src/app/routes/admin/money/AdminBalances.tsx`, `src/app/routes/admin/money/AdminMemberLedger.tsx`, `src/app/routes/admin/money/AdminMoney.test.tsx`, `src/app/routes/admin/money/money.css`
- **Depends on:** S12.3, S12.4, S12.5.
- **Tests first:** the Receipts nav row shows the needs-review count; the filter default switches by count; search filters (including by exact number); the admin sheet for a replaced or voided receipt shows the read-only content and banner but no Save/Download, Fix Details or overflow; the void confirm requires a reason and calls the API; Keep As Is sends `stateHash`; the member-ledger `Receipt` button opens the period sheet for that member and does **not** prefill from localStorage; on mobile the register shows `Open on a computer` for Bulk.
- Do: §8.2 E–F, with `receiptsAdminApi.ts` in this folder (S12.8 imports it).

### S12.8 Bulk receipts + ZIP (desktop) · M
- **Owns:** `src/app/routes/admin/money/receipts/bulk/`
- **Depends on:** S12.7 (stack on it). `chore/pdf-deps` must already be on main.
- **Tests first:** CSV parsing with errors (unknown email, bad personnummer, duplicate); the review statuses; a sequential run with idempotency keys of the form `bulk-receipt:{kind}:{key}:{memberId}`; a re-run reports replays as already issued; Retry Failed only retries failures; the ZIP contains N correctly named PDFs; below 768 px it shows `Open on a Computer`.
- Do: §8.2 G.

### S12.9 E2E, docs, device QA checklist · S
- **Owns:** `tests/e2e/receipts.spec.ts`, `docs/areas/receipts.md`, `docs/LAUNCH.md`, `docs/STATUS.md`, `docs/areas/ledger.md`
- **Depends on:** S12.6, S12.7, S12.8.
- **Tests first:** Playwright on Desktop, iPhone/WebKit and Android:
  - seed the ledger **deterministically through the API and the X-Test-Now clock** (never by clicking through screens; see the project memory on flaky click-through setups);
  - member: issue a calendar-year receipt → download → check `%PDF` magic bytes and the filename;
  - admin: void it → the member sees `Voided` with no Save button;
  - member: a new statement includes the freed items;
  - axe pass on all 3 new routes.
- Do: complete the area doc (routes, rules and error codes from §6, plus the §7.5 freeze rule), add §8.3 to LAUNCH, update STATUS and add a cross-link in the ledger doc.
- In `docs/areas/receipts.md`, add a **Manual privacy requests** section for admins:
  - **Access request:** the member's receipts are in the `receipts` array of their export.
  - **Deletion request:** erasing the member leaves issued receipts unchanged (7-year bookkeeping retention, DECISIONS ⚑1). Say so when replying to the member.

---

## 10. Orchestrator review checklist (root agent, per PR)

**Functional**
- [ ] Only kronor paid in cash appear (no waivers, reversals or goodwill credit); the total equals the sum of `receipt_entry.amount_sek`; the ledger is untouched (no ledger writes, no imports of ledger write functions).
- [ ] No double-receipting is possible (DB index plus the race test), and numbers are gap-free under concurrency and across the year boundary.
- [ ] Frozen: re-downloads are byte-identical; settings changes don't alter old receipts.
- [ ] Personnummer never appears in logs, audit rows, list endpoints (masked) or analytics; device storage is local only; erasure leaves receipts untouched and the export includes them (⚑1).
- [ ] No route gives a member drawable data for a non-active receipt, and no UI offers a PDF for one (⚑4).
- [ ] No edits to any released `layouts/v{N}.ts` or `golden/v{N}/` file; golden tests are green (§7.5).

**UI/UX**
- [ ] PWA rules: one primary button per view, 4-tier buttons, Title Case labels, sentence-case helpers, 44 px targets, 16 px inputs, safe-area-aware sheets, compact empty states with section subheaders.
- [ ] Copy matches §8 exactly (agents must not paraphrase).
- [ ] Save works through the share sheet on touch devices; there is no `window.open(blob)`; the PDF is pre-generated before the tap.
- [ ] Exited members can still list and download.

**Engineering**
- [ ] The Owns check passes; tests-first commit is red; typecheck, lint and test are green; Playwright is green on the 3 projects.
- [ ] The PDF chunk is lazy and the first-load bundle is unchanged (±2 KB) per `bundle-report.ts`.
- [ ] Feature flags gate both server and client; DECISIONS has new entries for any question that was asked.

---

## 11. Out of scope (v1)
Invoices/Faktura · downloading voided or replaced receipts · emailing PDFs from the server · storing PDFs in R2 · custom date ranges · receipts for payments not in the ledger · editing amounts · English PDFs · importing old KvittoMaker receipts into the register.
