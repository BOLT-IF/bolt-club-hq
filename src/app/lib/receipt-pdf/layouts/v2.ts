/**
 * Receipt layout version 2 (H3 visual sign-off, 2026-12-20).
 *
 * Uses Plus Jakarta Sans (static TTF, SIL OFL 1.1) for a crisp modern geometric look matching
 * KvittoMaker's Matteo proportions while staying ~85% smaller than Source Sans 3 (~126 KB raw).
 * Key differences from frozen v1:
 * - ISO 8601 accounting date (`YYYY-MM-DD`) instead of written month (`04 Mars 2027`).
 * - Right-aligned Totals labels & VAT note with compact `Betald` chevron tucked beside `Summa`.
 * - Single space in `Moms 0%`.
 * - Balanced 2-page pagination for 40-line receipts (`Sida 1 av 2` / `Sida 2 av 2`).
 * - `wrap()` splits on `[ \t]+` so `U+00A0` (NBSP) never breaks across lines.
 * - Optional fields are trimmed before emitting prefixes or blank lines.
 * - Totals always check remaining page height before drawing (even when `lines` is empty).
 * - Numeric table cells scale down smoothly (floor 7 pt) if an extreme value exceeds column width.
 *
 * FROZEN once released (plan §7.5, D22). Any future visual change ships as `v3.ts` with new
 * assets under `public/receipts/v3/` and new golden files. Do not patch this file after release.
 *
 * Units are PDF points. Vertical positions are tracked as `top` (distance from the top edge of
 * the page, growing downwards) and only converted to PDF coordinates (origin bottom-left) when
 * drawing.
 */
import type { PDFFont, PDFPage } from "pdf-lib";

import { formatCurrency } from "../../../../domain/receipts/format";
import { RECEIPT_STRINGS } from "../../../../domain/receipts/strings";
import type { ReceiptSnapshot } from "../../../../domain/receipts/types";
import type { AssetLoader } from "../assets";
import { loadPdfEngine } from "../engine";

const VERSION_DIR = "v2";

// --- Page geometry -------------------------------------------------------------------------
const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN_X = 68;
const MARGIN_TOP = 64;
const MARGIN_BOTTOM = 58;
const CONTENT_W = PAGE_W - 2 * MARGIN_X; // 459.28
const BOTTOM = PAGE_H - MARGIN_BOTTOM; // 783.89

// --- Type ----------------------------------------------------------------------------------
const BODY = 9.5;
const LINE_HEIGHT = 1.38;
const BODY_LINE = BODY * LINE_HEIGHT; // 13.11
const TITLE = 24;
const TITLE_LINE = TITLE * 1.2; // 28.8
const SMALL = 8;
const SMALL_LINE = SMALL * LINE_HEIGHT; // 11.04
const FOOTER = 8;
const FOOTER_FROM_BOTTOM = 30;
const MIN_NUM_SIZE = 7;
/** Cap height of Plus Jakarta Sans is 745 / 1000 em, so cap middle sits 0.3725 em above baseline. */
const CAP_MIDDLE = 0.3725;

// --- Blocks --------------------------------------------------------------------------------
const LOGO_W = 74;
const BLOCK_GAP = 22; // header → parties → table
const META_GAP = 6; // title → meta lines
const LABEL_GAP = 4; // bold label → first line
const COL_PRICE = 0.15;
const COL_QTY = 0.12;
const COL_SUM = 0.18;
const COL_DESC = 1 - COL_PRICE - COL_QTY - COL_SUM; // 55%
const CELL_GUTTER = 8;
const ROW_PAD = 5.5;
const HEAD_RULE = 1.5;
const ROW_RULE = 0.5;

const TOTALS_GAP = 26;
const TOTALS_W = CONTENT_W * 0.78;
const TOTALS_LABEL_OFFSET = 108; // distance from right edge to right-aligned totals labels
const TOTALS_PAD = 6;
const CHEVRON_W = 86;
const CHEVRON_H = 26;
const CHEVRON_PATH = "M0 0 H74 L86 13 L74 26 H0 Z";
const BADGE_CENTER_X = 38;
const BADGE_SIZE = 10;
const SUM_SIZE = 11.5;

const TOTALS_ROW1 = TOTALS_PAD + BODY_LINE + TOTALS_PAD;
const TOTALS_ROW2 = TOTALS_PAD + BODY_LINE + 2 + SMALL_LINE + TOTALS_PAD;
const TOTALS_ROW3 = 10 + CHEVRON_H + 10;
const TOTALS_H = TOTALS_ROW1 + TOTALS_ROW2 + TOTALS_ROW3;

const COLORS = {
  black: "#000000",
  ink: "#111111",
  meta: "#222222",
  grey: "#555555",
  note: "#666666",
  ruleRow: "#CCCCCC",
  ruleTotals: "#DDDDDD",
  green: "#4CAF50",
  white: "#FFFFFF",
} as const;

type Align = "left" | "right" | "center";

interface Fonts {
  regular: PDFFont;
  bold: PDFFont;
}

function hexToRgb(hex: string, rgb: (r: number, g: number, b: number) => unknown) {
  const n = parseInt(hex.slice(1), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

/**
 * Wrap on ASCII spaces and tabs only (`/[ \t]+/`) so non-breaking spaces (`U+00A0`) stay glued.
 * A single word wider than `maxWidth` is broken by characters.
 */
function wrap(font: PDFFont, size: number, text: string, maxWidth: number): string[] {
  const out: string[] = [];
  for (const paragraph of text.split(/\r\n|\r|\n/)) {
    let line = "";
    for (const word of paragraph.split(/[ \t]+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        line = candidate;
        continue;
      }
      if (line) out.push(line);
      let rest = word;
      while (font.widthOfTextAtSize(rest, size) > maxWidth && rest.length > 1) {
        let cut = rest.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > maxWidth) cut--;
        out.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      line = rest;
    }
    out.push(line);
  }
  return out;
}

export async function drawV2(s: ReceiptSnapshot, loadAsset: AssetLoader): Promise<Uint8Array> {
  const [{ pdfLib, fontkit }, regularBytes, boldBytes, logoBytes] = await Promise.all([
    loadPdfEngine(),
    loadAsset(`${VERSION_DIR}/fonts/PlusJakartaSans-Regular.ttf`),
    loadAsset(`${VERSION_DIR}/fonts/PlusJakartaSans-Bold.ttf`),
    loadAsset(`${VERSION_DIR}/logo.png`),
  ]);
  const { PDFDocument, rgb } = pdfLib;
  const color = (hex: string) => hexToRgb(hex, rgb) as ReturnType<typeof rgb>;

  const doc = await PDFDocument.create({ updateMetadata: false });
  // pdf-lib names fonts, images and graphics states with Math.random() suffixes; a counter
  // keeps the output byte-identical for the same snapshot.
  let suffix = 0;
  doc.context.addRandomSuffix = (prefix: string) => `${prefix}-${String(++suffix)}`;
  doc.registerFontkit(fontkit);

  doc.setTitle(`Kvitto ${s.number}`);
  doc.setAuthor(s.recipient.orgName);
  doc.setProducer("BOLT HQ");
  doc.setCreator("BOLT HQ");
  const issued = new Date(`${s.issuedOn}T12:00:00Z`);
  doc.setCreationDate(issued);
  doc.setModificationDate(issued);

  const fonts: Fonts = {
    regular: await doc.embedFont(regularBytes, { subset: true }),
    bold: await doc.embedFont(boldBytes, { subset: true }),
  };
  const logo = await doc.embedPng(logoBytes);

  const pages: PDFPage[] = [];
  const newPage = (): PDFPage => {
    const page = doc.addPage([PAGE_W, PAGE_H]);
    pages.push(page);
    return page;
  };
  let page = newPage();

  // --- Drawing primitives (`top` = distance from the page's top edge) -----------------------
  const text = (
    value: string,
    anchorX: number,
    lineTop: number,
    opts: {
      size?: number;
      bold?: boolean;
      color?: string;
      align?: Align;
      lineHeight?: number;
    } = {},
  ) => {
    const size = opts.size ?? BODY;
    const font = opts.bold ? fonts.bold : fonts.regular;
    const lineHeight = opts.lineHeight ?? size * LINE_HEIGHT;
    const width = font.widthOfTextAtSize(value, size);
    const x =
      opts.align === "right"
        ? anchorX - width
        : opts.align === "center"
          ? anchorX - width / 2
          : anchorX;
    page.drawText(value, {
      x,
      y: PAGE_H - (lineTop + lineHeight / 2 + size * CAP_MIDDLE),
      size,
      font,
      color: color(opts.color ?? COLORS.ink),
    });
  };
  const drawFitRight = (value: string, anchorX: number, lineTop: number, maxWidth: number) => {
    const width = fonts.regular.widthOfTextAtSize(value, BODY);
    const size = width > maxWidth ? Math.max(MIN_NUM_SIZE, BODY * (maxWidth / width)) : BODY;
    text(value, anchorX, lineTop, { size, align: "right", lineHeight: BODY_LINE });
  };
  const rule = (top: number, x1: number, x2: number, thickness: number, hex: string) => {
    page.drawLine({
      start: { x: x1, y: PAGE_H - top },
      end: { x: x2, y: PAGE_H - top },
      thickness,
      color: color(hex),
    });
  };
  const block = (
    lines: string[],
    anchorX: number,
    top: number,
    align: Align,
    opts: { bold?: boolean; color?: string } = {},
  ): number => {
    let y = top;
    for (const l of lines) {
      text(l, anchorX, y, { align, ...opts });
      y += BODY_LINE;
    }
    return y;
  };

  // --- Header: logo left, title and number/ISO date/period right -----------------------------
  const logoH = (logo.height / logo.width) * LOGO_W;
  page.drawImage(logo, {
    x: MARGIN_X,
    y: PAGE_H - MARGIN_TOP - logoH,
    width: LOGO_W,
    height: logoH,
  });

  const rightX = MARGIN_X + CONTENT_W;
  const metaLines = [
    `${RECEIPT_STRINGS.receiptNumberLabel} ${s.number}`,
    `${RECEIPT_STRINGS.dateLabel} ${s.issuedOn}`,
    `${RECEIPT_STRINGS.avserLabel} ${s.periodLabel}`,
  ].flatMap((l) => wrap(fonts.regular, BODY, l, CONTENT_W - LOGO_W - BLOCK_GAP));
  const metaH = TITLE_LINE + META_GAP + metaLines.length * BODY_LINE;
  const headerH = Math.max(logoH, metaH);
  let y = MARGIN_TOP + (headerH - metaH) / 2;
  text(RECEIPT_STRINGS.title, rightX, y, {
    size: TITLE,
    bold: true,
    align: "right",
    lineHeight: TITLE_LINE,
    color: COLORS.black,
  });
  block(metaLines, rightX, y + TITLE_LINE + META_GAP, "right", { color: COLORS.meta });

  // --- Parties -------------------------------------------------------------------------------
  const colW = CONTENT_W / 2 - 10;
  const partiesTop = MARGIN_TOP + headerH + BLOCK_GAP;
  const wrapCol = (l: string) => wrap(fonts.regular, BODY, l, colW);

  text(RECEIPT_STRINGS.payerLabel, MARGIN_X, partiesTop, { bold: true, color: COLORS.black });
  y = partiesTop + BODY_LINE + LABEL_GAP;
  const payerAddress = s.payer.address
    ?.split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const payerLines = [s.payer.name.trim(), ...(payerAddress ?? [])]
    .filter(Boolean)
    .flatMap(wrapCol);
  y = block(payerLines, MARGIN_X, y, "left");
  const pnr = s.payer.personnummer?.trim() ?? "";
  if (pnr !== "") {
    y = block(
      wrapCol(`${RECEIPT_STRINGS.personnummerLabel} ${pnr}`),
      MARGIN_X,
      y + LABEL_GAP,
      "left",
    );
  }
  const payerBottom = y;

  const r = s.recipient;
  const orgName = r.orgName.trim();
  const orgNr = r.orgNr.trim();
  const addr1 = r.addressLine1.trim();
  const addr2 = r.addressLine2.trim();
  const email = r.email.trim();
  const reference = r.reference.trim();
  text(RECEIPT_STRINGS.recipientLabel, rightX, partiesTop, {
    bold: true,
    align: "right",
    color: COLORS.black,
  });
  const recipientLines = [
    orgName,
    orgNr ? `${RECEIPT_STRINGS.orgNrPrefix} ${orgNr}` : "",
    addr1,
    addr2,
    email ? `${RECEIPT_STRINGS.emailPrefix} ${email}` : "",
    reference ? `${RECEIPT_STRINGS.referencePrefix} ${reference}` : "",
  ]
    .filter(Boolean)
    .flatMap(wrapCol);
  const recipientBottom = block(
    recipientLines,
    rightX,
    partiesTop + BODY_LINE + LABEL_GAP,
    "right",
  );

  // --- Table ---------------------------------------------------------------------------------
  const wDesc = CONTENT_W * COL_DESC;
  const wPrice = CONTENT_W * COL_PRICE;
  const wQty = CONTENT_W * COL_QTY;
  const wSum = CONTENT_W * COL_SUM;
  const xPriceRight = MARGIN_X + wDesc + wPrice - CELL_GUTTER;
  const xQtyRight = MARGIN_X + wDesc + wPrice + wQty - CELL_GUTTER;
  const xSumRight = rightX;

  const drawTableHeader = (top: number): number => {
    const h = ROW_PAD + BODY_LINE + ROW_PAD;
    const t = top + ROW_PAD;
    text(RECEIPT_STRINGS.tableDescription, MARGIN_X, t, { bold: true, color: COLORS.black });
    text(RECEIPT_STRINGS.tableUnitPrice, xPriceRight, t, {
      bold: true,
      align: "right",
      color: COLORS.black,
    });
    text(RECEIPT_STRINGS.tableQuantity, xQtyRight, t, {
      bold: true,
      align: "right",
      color: COLORS.black,
    });
    text(RECEIPT_STRINGS.tableSum, xSumRight, t, {
      bold: true,
      align: "right",
      color: COLORS.black,
    });
    rule(top + h, MARGIN_X, rightX, HEAD_RULE, COLORS.black);
    return top + h + HEAD_RULE / 2;
  };

  y = drawTableHeader(Math.max(payerBottom, recipientBottom) + BLOCK_GAP);

  // Rows may use the page down to `BOTTOM`, except the last row, which reserves space for Totals
  // so the Totals block is never orphaned on its own page.
  s.lines.forEach((l, i) => {
    const descLines = wrap(fonts.regular, BODY, l.description, wDesc - CELL_GUTTER);
    const rowH = ROW_PAD + descLines.length * BODY_LINE + ROW_PAD;
    const isLast = i === s.lines.length - 1;
    const limit = isLast ? BOTTOM - TOTALS_GAP - TOTALS_H : BOTTOM;
    if (y + rowH + ROW_RULE > limit) {
      page = newPage();
      y = drawTableHeader(MARGIN_TOP);
    }
    const t = y + ROW_PAD;
    block(descLines, MARGIN_X, t, "left");
    drawFitRight(formatCurrency(l.unitPriceSek), xPriceRight, t, wPrice - CELL_GUTTER);
    drawFitRight(String(l.quantity), xQtyRight, t, wQty - CELL_GUTTER);
    drawFitRight(formatCurrency(l.sumSek), xSumRight, t, wSum - CELL_GUTTER);
    rule(y + rowH + ROW_RULE / 2, MARGIN_X, rightX, ROW_RULE, COLORS.ruleRow);
    y += rowH + ROW_RULE;
  });

  // Guard Totals height even when `s.lines` is empty or a single tall row filled the page.
  if (y + TOTALS_GAP + TOTALS_H > BOTTOM) {
    page = newPage();
    y = drawTableHeader(MARGIN_TOP);
  }

  // --- Totals (right-aligned labels, compact Betald chevron beside Summa) --------------------
  const totalsLeft = rightX - TOTALS_W;
  const xLabelRight = rightX - TOTALS_LABEL_OFFSET;
  const total = formatCurrency(s.totalSek);
  y += TOTALS_GAP;

  text(RECEIPT_STRINGS.totalExclVat, xLabelRight, y + TOTALS_PAD, {
    align: "right",
    color: COLORS.grey,
  });
  text(total, rightX, y + TOTALS_PAD, { align: "right", color: COLORS.ink });
  y += TOTALS_ROW1;
  rule(y, totalsLeft, rightX, ROW_RULE, COLORS.ruleTotals);

  text(`${RECEIPT_STRINGS.moms} ${RECEIPT_STRINGS.momsZero}`, xLabelRight, y + TOTALS_PAD, {
    align: "right",
    color: COLORS.grey,
  });
  text(RECEIPT_STRINGS.momsAmount, rightX, y + TOTALS_PAD, { align: "right", color: COLORS.ink });
  text(RECEIPT_STRINGS.momsFreeLine, xLabelRight, y + TOTALS_PAD + BODY_LINE + 2, {
    size: SMALL,
    align: "right",
    color: COLORS.note,
  });
  y += TOTALS_ROW2;
  rule(y, totalsLeft, rightX, ROW_RULE, COLORS.ruleTotals);

  const chevronTop = y + 10;
  const chevLeft = xLabelRight - CHEVRON_W;
  page.drawSvgPath(CHEVRON_PATH, {
    x: chevLeft,
    y: PAGE_H - chevronTop,
    color: color(COLORS.green),
    borderWidth: 0,
  });
  text(RECEIPT_STRINGS.paidBadge, chevLeft + BADGE_CENTER_X, chevronTop, {
    size: BADGE_SIZE,
    bold: true,
    align: "center",
    color: COLORS.white,
    lineHeight: CHEVRON_H,
  });
  const sumLine = `${RECEIPT_STRINGS.sumLabel}   ${total}`;
  text(sumLine, rightX, chevronTop, {
    size: SUM_SIZE,
    bold: true,
    align: "right",
    color: COLORS.black,
    lineHeight: CHEVRON_H,
  });

  // --- Footer on every page of a multi-page receipt ------------------------------------------
  if (pages.length > 1) {
    pages.forEach((p, i) => {
      page = p;
      const label = `Sida ${String(i + 1)} av ${String(pages.length)}`;
      const width = fonts.regular.widthOfTextAtSize(label, FOOTER);
      p.drawText(label, {
        x: (PAGE_W - width) / 2,
        y: FOOTER_FROM_BOTTOM,
        size: FOOTER,
        font: fonts.regular,
        color: color(COLORS.black),
      });
    });
  }

  return doc.save({ useObjectStreams: false });
}
