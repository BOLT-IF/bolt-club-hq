// @vitest-environment node
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";

import { CURRENT_LAYOUT_VERSION } from "../../../domain/receipts/layout-version";
import { drawReceiptPdf } from "./draw";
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

  it("puts a 40-line receipt on 2 pages with `Sida 2 av 2` on the last (test 3)", async () => {
    const bytes = await draw(FORTY_LINES_FIXTURE);
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(2);
    const [first = [], second = []] = await extractPdfText(bytes);
    expect(second).toContain("Sida 2 av 2");
    expect(first).toContain("Sida 1 av 2");
    // The header row repeats on page 2; the totals (and Betald) only sit on the last page.
    expect(second).toContain("Beskrivning");
    expect(second).toContain("Betald");
    expect(first).not.toContain("Betald");
    expect(first.join("\n")).not.toContain("Totalt exkl moms");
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

  it("has a layout for CURRENT_LAYOUT_VERSION (§7.2)", () => {
    expect(LAYOUTS[CURRENT_LAYOUT_VERSION]).toBeTypeOf("function");
  });
});
