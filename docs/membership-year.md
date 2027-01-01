# Membership fees and Kvitto

## Contract

- A term starting July–December belongs to Fall of that year. January–June belongs to Spring of the preceding fee year. Fall 2026 covers Spring 2027. A new Spring-only member pays the configured Spring fee.
- Admins supply only dates. Preview Spring or Fall and the calendar year as the start date changes. Derive the English term name and period on create, clone, draft start-date edits and when opening sales, using the effective start date inside the transition. Opening repairs stale draft overrides. Preserve existing open, active and closed terms.
- Ignore valid legacy names on create and clone. Reject independent renames for dated seasons. Keep the existing API repair path for historical records without a season, where Kvitto uses the name verbatim. Keep series names editable.
- Allow multiple drafts. Serialize openings and return 409 if another open, active or closed term already occupies the target season and year. Do not rewrite or prevent normal transitions of existing published terms.
- Accept fee years 2000 through 2100, inclusive. Reject a start outside 2000-07-01 through 2101-06-30 with an actionable 422 before saving or opening. Never offer an unsupported year in Club Fees.
- A cached PWA may send both season and clubYear on create or clone. Accept and discard the pair only when both exactly match the date. Reject overrides, partial pairs and period fields on PATCH.
- Show both dated seasons in Club Fees. Use the actual season year on confirmations, new ledger notes and Swedish receipt lines.
- Exclude drafts from individual and bulk Kvitto periods and from charge attribution. An earlier draft cannot split an 85 kr Spring fee from a 900 kr pass. With both paid in 2027 the Spring statement and calendar statement each total 985 kr. Keep existing attribution order among published terms.
- In individual and bulk pickers, distinguish duplicate historical season labels by dates. Keep the Swedish label and frozen receipt content unchanged. A rejected clone can retry corrected dates with the same key. A successful clone remains replayable.
- Historical Spring fee keys may be calendar years. Review them against independent evidence before correcting coverage. A payment date alone cannot establish the intended season. Preserve ledger entries and issued receipt snapshots. Verify the corrected term and calendar previews, then use the existing receipt review and replacement flow when needed.

## Release checks

Exercise January and July starts, supported boundaries, cached requests, stale draft opening, Fall coverage, Spring-only billing, overlapping drafts and legacy fee data. Verify mobile and desktop forms, Kvitto preview, issue and PDF download. Review historical fees before rollout.

## Historical Spring review

Use a restricted operator terminal with DATABASE_URL set to the intended database. After deploying the billing fix, run `node --import tsx scripts/qa/review-spring-fees.ts` without arguments. This read-only report lists unreversed Spring charges with matching ledger entries. Keep its contents private. Start with `checkYear` rows where the charge year equals the stored key. Check notes and the printed season against the membership register, including prepayments. Check any linked receipt by number. Pause issuance for the affected member during correction and rerun the report afterward to catch any in-flight issues. Reissue can change the description but preserves the period label. Do not infer errors from dates alone.

For a confirmed Spring 2027 charge stored under 2027 instead of 2026, an authorized database operator can run the following command using the confirming admin’s ID and an evidence reference without personal data.

```sh
node --import tsx scripts/qa/review-spring-fees.ts --confirm FEE_ID MEMBER_ID 2027 ADMIN_ID TICKET_ID
```

This moves one coverage record back one year and logs the correction. Stale input, reversals, conflicting coverage in either year and inactive or non-admin reviewers block the operation. Escalate conflicts for reconciliation. Confirm coverage in Club Fees and check previews for unissued charges. Issued charges remain unavailable for duplicate issue. If a printed description needs correcting, an admin can explicitly reissue with a corrected description. The script never reissues or voids a Kvitto.
