# Receipts plan: discarded content

Text removed from the receipts plan during revision, kept here so nothing is lost. These sections are no longer part of the plan.

## Removed in v3 (2026-12-17)

### ⚑1 original proposal: wipe personal data from receipts on account deletion
Replaced by: a deletion request leaves issued receipts unchanged (7-year bookkeeping retention).

> | ⚑1 | Privacy erasure vs. keeping receipts | On erasure: blank `payer_address` and `personnummer` on all of the member's receipts, set `payer_name` to the "Former member" name, and **keep** the number, lines and amounts. | Keeps the number sequence and the club's totals intact while removing personal data. Ask the treasurer whether bookkeeping law (7 years) needs more. |

Server story S12.5 owned `src/worker/privacy/erasure.ts` for this, with this test:

> 15. erasure blanks address/personnummer, renames the payer, and keeps the number/lines/total (⚑1);

### ⚑4 original proposal: voided and replaced receipts stay downloadable with a stamp
Replaced by: voided and replaced receipts cannot be downloaded by anyone. Members see a status row only; admins see a read-only view on screen.

> | ⚑4 | Voided or replaced PDFs | They stay downloadable but carry a red diagonal stamp: **`MAKULERAD`** or **`ERSATT AV 20270009`**. | Stops a voided receipt from being re-used. |

PDF layout (§7.3):
> - **Stamp** (⚑4), drawn last when `status !== "active"`: the text `MAKULERAD` or `ERSATT AV {replacedByNumber}`, 48 pt Bold, `rgb(0.8,0.1,0.1)` at opacity 0.35, rotated 30°, centred on page 1.

Snapshot type (§5):
> `status: ReceiptStatus;` and `replacedByNumber: string | null; // for the "ERSATT AV" stamp (⚑4)`

Member receipt sheet (§8.1 D):
> - For replaced/voided receipts: a muted note `This receipt was replaced by 20270009.` or `Voided: {reason}`, and the button reads `Save Copy`; the PDF carries the stamp.

Past Receipts list (§8.1 B):
> - `DisclosureSection` `Past Receipts (N)`, closed by default: replaced/voided rows with a slate `Replaced` or red `Voided` pill.

PDF test, S12.3 item 4:
> 4. a voided fixture contains `MAKULERAD`;

Device QA row (§8.3):
> | Voided receipt copy shows the MAKULERAD stamp | | | | |

### ⚑7 detail: production flag default
v2 proposed `FLAG_RECEIPTS` `on` in production from the start. v3 keeps it `off` in production until the real-device check (H4) and the treasurer check (H2) pass, which matches what "ships switched off" meant.

## Removed in v4 (2026-12-17)

### Privacy screen edit (S12.9)
Removed because the privacy screen is hidden behind `FLAG_PRIVACY = "off"` (DECISIONS 2026-11-28), and privacy requests are handled manually. Replaced by a "Manual privacy requests" note in `docs/areas/receipts.md`.

S12.9 Owns had included `src/app/routes/privacy/PrivacyPage.tsx` and `src/app/routes/privacy/PrivacyPage.test.tsx`, with this task:

> - Privacy page (⚑1): in the retention card, add a list item after the ledger entry: `<strong>Receipts:</strong> kept for <strong>7 years</strong> under Swedish bookkeeping law, including the name, address and personnummer printed on them. Erasing your account doesn't remove issued receipts.` Add a test that asserts this text.

The v3 ⚑1 row also said "The privacy page says so"; v4 says it is recorded in DECISIONS and the area doc instead.
