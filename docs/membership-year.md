# Membership fees and Kvitto

## Contract

- A term starting July–December belongs to Fall of that year. January–June belongs to Spring of the preceding fee year. Fall 2026 covers Spring 2027. A new Spring-only member pays the configured Spring fee.
- Admins supply a name and dates. Derive the period on create, clone, draft start-date edits and when opening sales, using the effective start date inside the transition. Opening repairs stale draft overrides. Preserve existing open, active and closed terms.
- Accept fee years 2000 through 2100, inclusive. Reject a start outside 2000-07-01 through 2101-06-30 with an actionable 422 before saving or opening. Never offer an unsupported year in Club Fees.
- A cached PWA may send both season and clubYear on create or clone. Accept and discard the pair only when both exactly match the date. Reject overrides, partial pairs and period fields on PATCH.
- Show both dated seasons in Club Fees. Use the actual season year on confirmations, new ledger notes and Swedish receipt lines.
- Exclude drafts from individual and bulk Kvitto periods and from charge attribution. An earlier draft cannot split an 85 kr Spring fee from a 900 kr pass. With both paid in 2027 the Spring statement and calendar statement each total 985 kr. Keep existing attribution order among published terms.
- Historical Spring fee keys may be calendar years. Review them against independent evidence before correcting coverage. A payment date alone cannot establish the intended season. Preserve ledger entries and issued receipt snapshots. Verify the corrected term and calendar previews, then use the existing receipt review and replacement flow when needed.

## Release checks

Exercise January and July starts, supported boundaries, cached requests, stale draft opening, Fall coverage, Spring-only billing, overlapping drafts and legacy fee data. Verify mobile and desktop forms, Kvitto preview, issue and PDF download. Review historical fees before rollout.
