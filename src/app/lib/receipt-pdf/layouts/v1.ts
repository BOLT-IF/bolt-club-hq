/**
 * Receipt layout version 1 (plan §7.3).
 *
 * FROZEN once merged (plan §7.5, D22). Receipts are redrawn from their snapshot on every
 * download for seven years, so nothing here may change the output: not spacing, wording, fonts,
 * the logo, nor anything a pdf-lib upgrade could change. A visual change is a new `v2.ts`
 * with assets under `public/receipts/v2/` and new golden files. Do not patch this file.
 *
 * Units are PDF points. Vertical positions are tracked as `top` (distance from the top edge of
 * the page, growing downwards) and only converted to PDF coordinates (origin bottom-left) when
 * drawing.
 */
import type { PDFFont, PDFPage } from "pdf-lib";

import { formatCurrency, formatDateSwedish } from "../../../../domain/receipts/format";
import { RECEIPT_STRINGS } from "../../../../domain/receipts/strings";
import type { ReceiptSnapshot } from "../../../../domain/receipts/types";
import type { AssetLoader } from "../assets";
import { loadPdfEngine } from "../engine";

const VERSION_DIR = "v1";

// --- Page geometry -------------------------------------------------------------------------
const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 72;
const CONTENT_W = PAGE_W - 2 * MARGIN; // 451.28
const BOTTOM = PAGE_H - MARGIN; // lowest `top` content may reach

// --- Type ----------------------------------------------------------------------------------
const BODY = 10;
const LINE_HEIGHT = 1.35;
const BODY_LINE = BODY * LINE_HEIGHT; // 13.5
const TITLE = 24;
const TITLE_LINE = TITLE * 1.2;
const SMALL = 8.5;
const SMALL_LINE = SMALL * LINE_HEIGHT;
const FOOTER = 8;
const FOOTER_FROM_BOTTOM = 36;
/** Cap height of Source Sans 3 is ~0.66 em, so the middle of a capital sits 0.33 em above the baseline. */
const CAP_MIDDLE = 0.33;

// --- Blocks --------------------------------------------------------------------------------
/** The logo file is trimmed to the mark; 78 pt keeps the mark the size it had in the 144 pt padded original (558/1024 of it). */
const LOGO_W = 78;
const BLOCK_GAP = 20; // header → parties → table
const LABEL_GAP = 4; // bold label → first line
const COL_PRICE = 0.15;
const COL_QTY = 0.12;
const COL_SUM = 0.18;
const COL_DESC = 1 - COL_PRICE - COL_QTY - COL_SUM; // 55%
const CELL_GUTTER = 8; // right padding of the left-hand columns
/** Vertical padding of a table row (and the header row): this much above AND below the text (KvittoMaker's 8 px). */
const ROW_PAD = 6;
const HEAD_RULE = 1.5;
const ROW_RULE = 0.5;

const TOTALS_GAP = 30;
const TOTALS_W = CONTENT_W * 0.8;
const TOTALS_PAD = 6;
const CHEVRON_H = 32;
const CHEVRON_PATH = "M0 0 H102 L118 16 L102 32 H0 Z";
const BADGE_CENTER_X = 52;
const BADGE = 11;
const SUM_SIZE = 12;

const TOTALS_ROW1 = TOTALS_PAD + BODY_LINE + TOTALS_PAD;
const TOTALS_ROW2 = TOTALS_PAD + BODY_LINE + 2 + SMALL_LINE + TOTALS_PAD;
const TOTALS_ROW3 = 8 + CHEVRON_H + 8;
const TOTALS_H = TOTALS_ROW1 + TOTALS_ROW2 + TOTALS_ROW3;

const COLORS = {
  black: "#000000",
  grey: "#555555",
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

/** Wrap on spaces; a single word wider than the column is broken by characters. */
function wrap(font: PDFFont, size: number, text: string, maxWidth: number): string[] {
  const out: string[] = [];
  for (const paragraph of text.split(/\r\n|\r|\n/)) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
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

export async function drawV1(s: ReceiptSnapshot, loadAsset: AssetLoader): Promise<Uint8Array> {
  const [{ pdfLib, fontkit }, regularBytes, boldBytes, logoBytes] = await Promise.all([
    loadPdfEngine(),
    loadAsset(`${VERSION_DIR}/fonts/SourceSans3-Regular.ttf`),
    loadAsset(`${VERSION_DIR}/fonts/SourceSans3-Bold.ttf`),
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
      color: color(opts.color ?? COLORS.black),
    });
  };
  const rule = (top: number, x1: number, x2: number, thickness: number, hex: string) => {
    page.drawLine({
      start: { x: x1, y: PAGE_H - top },
      end: { x: x2, y: PAGE_H - top },
      thickness,
      color: color(hex),
    });
  };
  /** Draws wrapped lines top-down; returns the `top` below the last one. */
  const block = (
    lines: string[],
    anchorX: number,
    top: number,
    align: Align,
    opts: { bold?: boolean } = {},
  ): number => {
    let y = top;
    for (const l of lines) {
      text(l, anchorX, y, { align, ...opts });
      y += BODY_LINE;
    }
    return y;
  };

  // --- Header: logo left, title and number/date/period right ---------------------------------
  const logoH = (logo.height / logo.width) * LOGO_W;
  page.drawImage(logo, { x: MARGIN, y: PAGE_H - MARGIN - logoH, width: LOGO_W, height: logoH });

  const rightX = MARGIN + CONTENT_W;
  const metaLines = [
    `${RECEIPT_STRINGS.receiptNumberLabel} ${s.number}`,
    `${RECEIPT_STRINGS.dateLabel} ${formatDateSwedish(s.issuedOn)}`,
    `${RECEIPT_STRINGS.avserLabel} ${s.periodLabel}`,
  ].flatMap((l) => wrap(fonts.regular, BODY, l, CONTENT_W - LOGO_W - BLOCK_GAP));
  const metaH = TITLE_LINE + 8 + metaLines.length * BODY_LINE;
  // KvittoMaker centres the title block against the logo.
  const headerH = Math.max(logoH, metaH);
  let y = MARGIN + (headerH - metaH) / 2;
  text(RECEIPT_STRINGS.title, rightX, y, {
    size: TITLE,
    bold: true,
    align: "right",
    lineHeight: TITLE_LINE,
  });
  block(metaLines, rightX, y + TITLE_LINE + 8, "right");

  // --- Parties -----------------------------------------------------------------------------
  const colW = CONTENT_W / 2 - 10;
  const partiesTop = MARGIN + headerH + BLOCK_GAP;
  const wrapCol = (l: string) => wrap(fonts.regular, BODY, l, colW);

  text(RECEIPT_STRINGS.payerLabel, MARGIN, partiesTop, { bold: true });
  y = partiesTop + BODY_LINE + LABEL_GAP;
  const payerLines = [s.payer.name, ...(s.payer.address ? [s.payer.address] : [])].flatMap(wrapCol);
  y = block(payerLines, MARGIN, y, "left");
  if (s.payer.personnummer?.trim()) {
    y = block(
      wrapCol(`${RECEIPT_STRINGS.personnummerLabel} ${s.payer.personnummer.trim()}`),
      MARGIN,
      y + LABEL_GAP,
      "left",
    );
  }
  const payerBottom = y;

  const r = s.recipient;
  text(RECEIPT_STRINGS.recipientLabel, rightX, partiesTop, { bold: true, align: "right" });
  const recipientLines = [
    r.orgName,
    `${RECEIPT_STRINGS.orgNrPrefix} ${r.orgNr}`,
    r.addressLine1,
    r.addressLine2,
    r.email && `${RECEIPT_STRINGS.emailPrefix} ${r.email}`,
    r.reference && `${RECEIPT_STRINGS.referencePrefix} ${r.reference}`,
  ]
    .filter((l) => l.trim() !== "")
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
  const xPriceRight = MARGIN + wDesc + wPrice - CELL_GUTTER;
  const xQtyRight = MARGIN + wDesc + wPrice + wQty - CELL_GUTTER;
  const xSumRight = rightX;

  const drawTableHeader = (top: number): number => {
    const h = ROW_PAD + BODY_LINE + ROW_PAD;
    const t = top + ROW_PAD;
    text(RECEIPT_STRINGS.tableDescription, MARGIN, t, { bold: true });
    text(RECEIPT_STRINGS.tableUnitPrice, xPriceRight, t, { bold: true, align: "right" });
    text(RECEIPT_STRINGS.tableQuantity, xQtyRight, t, { bold: true, align: "right" });
    text(RECEIPT_STRINGS.tableSum, xSumRight, t, { bold: true, align: "right" });
    rule(top + h, MARGIN, rightX, HEAD_RULE, COLORS.black);
    return top + h + HEAD_RULE / 2;
  };

  y = drawTableHeader(Math.max(payerBottom, recipientBottom) + BLOCK_GAP);

  // Rows may use the page down to the bottom margin, except the last row, which must leave room
  // for the totals so they are never alone on a page (DECISIONS 2026-12-17).
  s.lines.forEach((l, i) => {
    const descLines = wrap(fonts.regular, BODY, l.description, wDesc - CELL_GUTTER);
    const rowH = ROW_PAD + descLines.length * BODY_LINE + ROW_PAD;
    const isLast = i === s.lines.length - 1;
    const limit = isLast ? BOTTOM - TOTALS_GAP - TOTALS_H : BOTTOM;
    if (y + rowH + ROW_RULE > limit) {
      page = newPage();
      y = drawTableHeader(MARGIN);
    }
    const t = y + ROW_PAD;
    block(descLines, MARGIN, t, "left");
    text(formatCurrency(l.unitPriceSek), xPriceRight, t, { align: "right" });
    text(String(l.quantity), xQtyRight, t, { align: "right" });
    text(formatCurrency(l.sumSek), xSumRight, t, { align: "right" });
    rule(y + rowH, MARGIN, rightX, ROW_RULE, COLORS.ruleRow);
    y += rowH + ROW_RULE;
  });

  // --- Totals (always on the last page) ------------------------------------------------------
  const totalsLeft = rightX - TOTALS_W;
  const total = formatCurrency(s.totalSek);
  y += TOTALS_GAP;

  text(RECEIPT_STRINGS.totalExclVat, totalsLeft, y + TOTALS_PAD, { color: COLORS.grey });
  text(total, rightX, y + TOTALS_PAD, { align: "right" });
  y += TOTALS_ROW1;
  rule(y, totalsLeft, rightX, ROW_RULE, COLORS.ruleTotals);

  text(`${RECEIPT_STRINGS.moms}    ${RECEIPT_STRINGS.momsZero}`, totalsLeft, y + TOTALS_PAD, {
    color: COLORS.grey,
  });
  text(RECEIPT_STRINGS.momsAmount, rightX, y + TOTALS_PAD, { align: "right" });
  text(RECEIPT_STRINGS.momsFreeLine, totalsLeft, y + TOTALS_PAD + BODY_LINE + 2, {
    size: SMALL,
    color: COLORS.grey,
  });
  y += TOTALS_ROW2;
  rule(y, totalsLeft, rightX, ROW_RULE, COLORS.ruleTotals);

  const chevronTop = y + 8;
  page.drawSvgPath(CHEVRON_PATH, {
    x: totalsLeft,
    y: PAGE_H - chevronTop,
    color: color(COLORS.green),
    borderWidth: 0,
  });
  text(RECEIPT_STRINGS.paidBadge, totalsLeft + BADGE_CENTER_X, chevronTop, {
    size: BADGE,
    bold: true,
    align: "center",
    color: COLORS.white,
    lineHeight: CHEVRON_H,
  });
  const sumLine = `${RECEIPT_STRINGS.sumLabel}  ${total}`;
  text(sumLine, rightX, chevronTop, {
    size: SUM_SIZE,
    bold: true,
    align: "right",
    lineHeight: CHEVRON_H,
  });

  // --- Footer on every page of a multi-page receipt ----------------------------------------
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
