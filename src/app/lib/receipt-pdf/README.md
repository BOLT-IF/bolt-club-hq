# Receipt PDF engine

Draws a receipt ("Kvitto") in the browser with `pdf-lib` from a frozen `ReceiptSnapshot`. The server never renders PDFs. Spec: `docs/plans/RECEIPTS-PLAN-v6.md` §7; notes for maintainers: `docs/areas/receipts.md`.

## The layout-freeze rule (read this before touching anything)

A receipt is kept for seven years and **redrawn from its snapshot on every download**, so the PDF for an issued receipt must never change.

- `layouts/v1.ts`, `public/receipts/v1/` and `golden/v1/` are **frozen** once merged. Do not edit them: not spacing, not wording, not fonts, not the logo.
- A visual change, a bug fix that changes output, or a `pdf-lib` / `@pdf-lib/fontkit` upgrade that changes output becomes **version 2**:
  1. add `layouts/v2.ts` and register it in `layouts/index.ts`;
  2. add assets under `public/receipts/v2/` (every asset path contains its version);
  3. add `golden/v2/{one-line,six-lines,forty-lines}.pdf`: set `VERSION` in `generate-golden.test.ts`, set the fixtures' `layoutVersion`, run it with `GENERATE_GOLDEN=1`, and add the version to `golden.test.ts`;
  4. bump `CURRENT_LAYOUT_VERSION` in `src/domain/receipts/layout-version.ts`. Old versions stay in the code forever.
- `golden.test.ts` requires byte equality with the committed files. If it fails, **you changed v1: revert your change**. Do not regenerate a golden file.
- `pdf-lib` and `@pdf-lib/fontkit` are pinned to exact versions. An upgrade PR must keep every golden test green, or ship as a new layout version.
- Found a real defect in v1 (for example a wrong total)? Stop and ask the integrator. The fix goes into v2; v1 is never patched.

## Files

| Path | Purpose |
|---|---|
| `draw.ts` | `drawReceiptPdf(snapshot, { loadAssets? })`: checks `status` and `layoutVersion`, dispatches to a layout |
| `layouts/index.ts`, `layouts/v1.ts`, `layouts/v2.ts` | version → drawing function; frozen v1 and current v2 drawing code |
| `engine.ts` | loads pdf-lib and fontkit once, together, on first use (memoised) |
| `charset.ts` | the printable-character contract (`RECEIPT_CHARSET_RANGES`, `isReceiptPrintable`); no browser imports, the Worker uses it too |
| `assets.ts` | `AssetLoader` seam: the browser fetches `/receipts/<path>` (cached in memory); Node tests read `public/receipts/` from disk |
| `filename.ts`, `savePdf.ts`, `zip.ts` | `receiptFilename`, `savePdf` (share sheet or download, §7.4), `zipPdfs` (fflate, level 0) |
| `usePreparedPdf.ts` | hook that pre-draws the PDF so the Save button can call `savePdf` synchronously inside the tap |
| `golden/fixtures.ts`, `golden/v1/`, `golden/v2/` | fixed snapshots and the PDFs drawn from them (v1 frozen, v2 current) |
| `test-support.ts` | test-only: disk asset loader and a PDF text extractor |

`pdf-lib`, `@pdf-lib/fontkit` and `fflate` are loaded with dynamic `import()` so they stay out of the first-load bundle.

## Fonts (SIL OFL 1.1)

`public/receipts/v2/fonts/` holds **Plus Jakarta Sans** Regular and Bold (static TTF, Google Fonts v12) from <https://github.com/tokotype/PlusJakartaSans>, copyright 2020 The Plus Jakarta Sans Project Authors, licensed under the SIL Open Font License 1.1 (`OFL.txt` alongside). v2 is the current layout (`CURRENT_LAYOUT_VERSION = 2`): ~126 KB raw fonts (~85% smaller than v1), ISO 8601 dates (`YYYY-MM-DD`), right-aligned Totals with compact `Betald` chevron, and balanced 2-page pagination for 40-line receipts (`Sida 1 av 2` / `Sida 2 av 2`).

`public/receipts/v1/fonts/` holds **Source Sans 3** Regular and Bold (release `3.052R`, TTF) from <https://github.com/adobe-fonts/source-sans>, copyright 2010-2024 Adobe, licensed under the SIL Open Font License 1.1. The licence is in `OFL.txt` next to them and must ship with the fonts. They replace KvittoMaker's Penumbra Sans and Matteo, which are **never** committed (this repo is public).

To fetch them again: `gh release download 3.052R -R adobe-fonts/source-sans -p 'TTF-source-sans-3.052R.zip'`, then copy `TTF/SourceSans3-Regular.ttf` and `TTF/SourceSans3-Bold.ttf`.

The fonts are the **full, unmodified** release files; pdf-lib embeds only the glyphs a receipt uses. Never edit them. The characters a receipt may contain are fixed by `charset.ts` (the full fonts cover all of it; tested). Widening that set is a new layout version.

## Regenerating the logo

`public/receipts/v1/logo.png` is KvittoMaker's `assets/logo.png` **trimmed to the visible mark** (the original is a 1024 px square with about 30% transparent padding), resized to 576 px wide and saved as a 256-colour PNG, at most 80 KB. The layout draws it 78 pt wide so the mark lines up with the text margin. With `sharp`:

```js
// node trim-logo.cjs  (sharp is in node_modules)
require("sharp")("../kvittoMaker/assets/logo.png")
  .trim({ threshold: 10 }).resize({ width: 576 })
  .png({ compressionLevel: 9, palette: true, quality: 95, colours: 256, effort: 10, dither: 0.5 })
  .toFile("public/receipts/v1/logo.png");
```

(`sips -Z` cannot trim transparency; a plain resize leaves the padding and is over the size limit once trimmed.) Never overwrite the v1 logo with a different picture; a new logo is `public/receipts/v2/logo.png`.

## Regenerating the golden files (new layout versions only)

```sh
GENERATE_GOLDEN=1 npx vitest run --project ui src/app/lib/receipt-pdf/generate-golden.test.ts
```

The generator refuses to overwrite an existing file.
