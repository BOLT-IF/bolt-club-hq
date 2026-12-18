// @vitest-environment node
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";

import { CURRENT_LAYOUT_VERSION } from "../../../domain/receipts/layout-version";
import { drawReceiptPdf } from "./draw";
import { ReceiptPdfError } from "./errors";
import { FORTY_LINES_FIXTURE, ONE_LINE_FIXTURE, SIX_LINES_FIXTURE } from "./golden/fixtures";
import { LAYOUTS } from "./layouts";
import { extractPdfText, loadAssetsFromDisk } from "./test-support";

const draw = (s: Parameters<typeof drawReceiptPdf>[0]) =>
  drawReceiptPdf(s, { loadAssets: loadAssetsFromDisk });

describe("drawReceiptPdf", () => {
  it("is byte-identical when the same snapshot is drawn twice (test 1)", async () => {
    const [a, b] = [await draw(SIX_LINES_FIXTURE), await draw(SIX_LINES_FIXTURE)];
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it("prints the fixed texts, the period and the Swedish capitals (test 2)", async () => {
    const [page] = await extractPdfText(await draw(ONE_LINE_FIXTURE));
    const text = (page ?? []).join("\n");
    expect(text).toContain("KVITTO");
    expect(text).toContain("N°: 20270001");
    expect(text).toContain("Datum: 04 Mars 2027");
    expect(text).toContain("Avser: Vårtermin 2027");
    expect(text).toContain("Betalare");
    expect(text).toContain("Åsa Öberg");
    expect(text).toContain("Personnummer: 19900101-1239");
    expect(text).toContain("Betalningsmottagare");
    expect(text).toContain("Org.nr: 802552-8749");
    expect(text).toContain("Vår referens: Ashok Bommisetti");
    expect(text).toContain("Momsbefriad verksamhet enligt mervärdesskattelagen (ML)");
    expect(text).toContain("Terminsavgift för badmintonspel, Vårtermin 2027");
    expect(text).toContain("Ö");
    expect(text).toContain("Betald");
    expect(text).toContain("1 330 kr");
    expect(text).not.toContain("Sida");
  });

  it("leaves out the payer address and personnummer when they are null", async () => {
    const [page] = await extractPdfText(await draw(SIX_LINES_FIXTURE));
    const text = (page ?? []).join("\n");
    expect(text).toContain("René Åkesson-Lindqvist");
    expect(text).not.toContain("Personnummer");
  });

  it("sets deterministic document metadata (§7.3)", async () => {
    const doc = await PDFDocument.load(await draw(ONE_LINE_FIXTURE), { updateMetadata: false });
    expect(doc.getTitle()).toBe("Kvitto 20270001");
    expect(doc.getAuthor()).toBe("BOLT Idrottsförening");
    expect(doc.getProducer()).toBe("BOLT HQ");
    expect(doc.getCreator()).toBe("BOLT HQ");
    expect(doc.getCreationDate()?.toISOString()).toBe("2027-03-04T12:00:00.000Z");
    expect(doc.getModificationDate()?.toISOString()).toBe("2027-03-04T12:00:00.000Z");
  });

  it("paginates a 40-line receipt: header repeats, totals only on the last page, footer `Sida n av N` (test 3)", async () => {
    const bytes = await draw(FORTY_LINES_FIXTURE);
    const pages = await extractPdfText(bytes);
    const count = (await PDFDocument.load(bytes)).getPageCount();
    expect(count).toBe(3);
    expect(pages).toHaveLength(count);
    pages.forEach((strings, i) => {
      const last = i === count - 1;
      expect(strings, `page ${String(i + 1)} footer`).toContain(
        `Sida ${String(i + 1)} av ${String(count)}`,
      );
      expect(strings, `page ${String(i + 1)} header row`).toContain("Beskrivning");
      // Never a page with only the repeated header: every page carries table rows.
      expect(strings.filter((t) => t.startsWith("Drop-in")).length).toBeGreaterThan(0);
      for (const totals of ["Totalt exkl moms", "Betald", "Summa  7 890 kr"]) {
        expect(strings.includes(totals), `${totals} on page ${String(i + 1)}`).toBe(last);
      }
    });
    // Every line is printed exactly once, in order.
    const rows = pages.flat().filter((t) => t.startsWith("Drop-in"));
    expect(rows).toEqual(FORTY_LINES_FIXTURE.lines.map((l) => l.description));
  });

  it("moves the last row onto a new page together with the totals when they do not fit", async () => {
    // Find a row count where page 1 holds all rows but not the totals: the last row must move.
    for (let n = 14; n <= 22; n++) {
      const lines = FORTY_LINES_FIXTURE.lines.slice(0, n);
      const bytes = await draw({
        ...FORTY_LINES_FIXTURE,
        lines,
        totalSek: lines.reduce((sum, l) => sum + l.sumSek, 0),
      });
      const pages = await extractPdfText(bytes);
      const last = pages[pages.length - 1] ?? [];
      expect(last).toContain("Betald");
      expect(last.some((t) => t.startsWith("Drop-in"))).toBe(true);
      if (pages.length > 1) expect(pages[0]).not.toContain("Betald");
    }
  });

  it("throws receipt_not_active for a non-active snapshot (test 4)", async () => {
    const voided = { ...ONE_LINE_FIXTURE, status: "voided" } as unknown as typeof ONE_LINE_FIXTURE;
    await expect(draw(voided)).rejects.toThrow("receipt_not_active");
  });

  it("throws unknown_layout_version for a version it does not have (test 4)", async () => {
    await expect(draw({ ...ONE_LINE_FIXTURE, layoutVersion: 99 })).rejects.toThrow(
      "unknown_layout_version",
    );
  });

  it.each([
    ["payer name", { payer: { ...ONE_LINE_FIXTURE.payer, name: "王小明" } }],
    ["payer address", { payer: { ...ONE_LINE_FIXTURE.payer, address: "Gatan 1 😀" } }],
    ["period label", { periodLabel: "Vårtermin Ω" }],
    ["line description", { lines: [{ ...ONE_LINE_FIXTURE.lines[0]!, description: "Avgift 王" }] }],
    ["recipient", { recipient: { ...ONE_LINE_FIXTURE.recipient, reference: "Ashok \u200d" } }],
  ])("throws unprintable_text instead of a blank glyph: %s", async (_name, patch) => {
    const err: unknown = await draw({ ...ONE_LINE_FIXTURE, ...patch }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReceiptPdfError);
    expect((err as ReceiptPdfError).code).toBe("unprintable_text");
  });

  it("has a layout for CURRENT_LAYOUT_VERSION (§7.2)", () => {
    expect(LAYOUTS[CURRENT_LAYOUT_VERSION]).toBeTypeOf("function");
  });
});
