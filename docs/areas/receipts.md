# Receipts (Kvitto), epic E12

Period receipts ("Kvitto") for fees a member has fully paid, replacing the separate KvittoMaker app. The full spec is in [`docs/plans/RECEIPTS-PLAN-v6.md`](../plans/RECEIPTS-PLAN-v6.md); section numbers below refer to it. Decisions are in `docs/DECISIONS.md` (2026-12-17). Flag: `receipts` (`FLAG_RECEIPTS`). It is `"off"` in production and preview until the treasurer check (H2) and real-device QA (H4) pass, and receipts also need `FLAG_MONEY`.

**Status:** S12.0 contract merged. S12.1–S12.9 not built yet. S12.9 completes this doc.

## Data (migration `0013_receipts`, `db/schema/receipts.ts`)
- `receipt`: one issued receipt, frozen at issue. Only `status`, `status_changed_*`, `void_reason` and `review_ack_*` change afterwards. Rows are never deleted. `layout_version` records which PDF layout draws it (§7.5).
- `receipt_entry`: the ledger charges a receipt covers and the kronor of each. The partial unique index `receipt_entry_one_active` allows a ledger entry on at most one **active** receipt. Voiding or reissuing sets `active = false`, which frees the entry.
- `receipt_number_seq`: gap-free counter per Stockholm year, giving numbers `YYYYNNNN` (e.g. `20270001`).
- `club_settings.receipt_*`: the recipient ("Betalningsmottagare") block, seeded with KvittoMaker's values and snapshotted onto each receipt.
- Shared types: `src/domain/receipts/types.ts`. Current layout version: `src/domain/receipts/layout-version.ts`.

## Rules already in force
- **The ledger is never written by receipts code.** Receipts only reference ledger rows.
- **Account deletion keeps receipts.** `POST /admin/members/:id/erase` leaves `receipt` and `receipt_entry` rows unchanged, because of the 7-year bookkeeping retention (DECISIONS ⚑1). `privacy.db.test.ts` asserts this.
- **Export:** `GET /me/export` includes a `receipts` array covering every status. It leaves out `issuedBy`, `statusChangedBy`, `reviewAckBy` and `idempotencyKey`.
- **Inbox-only notices:** `createNotifyPort(...).notify({ ..., push: false })` writes the inbox row only. Admin-issued receipts use it.

## Manual privacy requests (admins)
The in-app privacy screen is hidden (`FLAG_PRIVACY` off), so privacy requests are handled by hand:
- **Access request:** the member's receipts are in the `receipts` array of their export (`GET /me/export`).
- **Deletion request:** erasing the member leaves their issued receipts unchanged, including name, address and personnummer, because the club must keep accounting records for 7 years. Say so when replying to the member.
