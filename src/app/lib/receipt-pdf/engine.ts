/**
 * Loads pdf-lib and fontkit (about 510 KB gzip together, plan §7.1, DECISIONS 2026-12-17) exactly
 * once, together, and only when a PDF is actually drawn: that is, when a receipt sheet opens.
 * Nothing that merely imports `receipt-pdf` (the receipts list, `/money`) pulls them in, because
 * both are reached only through `import()` here.
 *
 * The promise is memoised, so a second receipt costs nothing. A failed load is forgotten so
 * "Try Again" can succeed.
 */
type PdfLib = typeof import("pdf-lib");
type Fontkit = Parameters<PdfLib["PDFDocument"]["prototype"]["registerFontkit"]>[0];

export interface PdfEngine {
  pdfLib: PdfLib;
  fontkit: Fontkit;
}

let engine: Promise<PdfEngine> | undefined;

export function loadPdfEngine(): Promise<PdfEngine> {
  engine ??= Promise.all([import("pdf-lib"), import("@pdf-lib/fontkit")]).then(
    ([pdfLib, fontkit]) => ({ pdfLib, fontkit: fontkit.default }),
  );
  engine.catch(() => {
    engine = undefined;
  });
  return engine;
}
