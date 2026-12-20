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

  it("moves a wrapped multi-line last row onto the next page together with the totals", async () => {
    const singleLineRow = {
      description: "Terminsavgift",
      unitPriceSek: 100,
      quantity: 1,
      sumSek: 100,
    };
    const wrappedLastRow = {
      description:
        "Terminsavgift för badmintonspel inklusive extra hallbokning, fjäderbollar och träningspass under hela höstterminen",
      unitPriceSek: 100,
      quantity: 1,
      sumSek: 100,
    };
    // 12 single-line rows fit completely on page 1 with totals; wrapping the 12th pushes it + totals to page 2.
    const baseLines = [...FORTY_LINES_FIXTURE.lines.slice(0, 11), singleLineRow];
    const singlePages = await extractPdfText(
      await draw({
        ...FORTY_LINES_FIXTURE,
        lines: baseLines,
        totalSek: baseLines.reduce((sum, l) => sum + l.sumSek, 0),
      }),
    );
    expect(singlePages).toHaveLength(1);

    const wrappedLines = [...FORTY_LINES_FIXTURE.lines.slice(0, 11), wrappedLastRow];
    const pages = await extractPdfText(
      await draw({
        ...FORTY_LINES_FIXTURE,
        lines: wrappedLines,
        totalSek: wrappedLines.reduce((sum, l) => sum + l.sumSek, 0),
      }),
    );
    expect(pages).toHaveLength(2);
    expect(pages[0]).not.toContain("Betald");
    expect(pages[1]).toContain("Beskrivning");
    expect(pages[1]).toContain("Betald");
    expect(pages[1]?.some((t) => t.startsWith("Terminsavgift för badmintonspel"))).toBe(true);
    expect(pages[1]).toContain("Sida 2 av 2");
  });

  it("renders a 3-line max-length (160 char) payer address together with personnummer", async () => {
    const line1 = "Långa Allégatan 123, lägenhet 45B, c/o Övervakningsföreningen";
    const line2 = "Byggnad Norra Entrén, uppgång 7, våning 3, postbox 9876";
    const line3 = "191 37 Sollentuna, Stockholms län, Sverige";
    const address = `${line1}\n${line2}\n${line3}`.slice(0, 160);
    expect(address.split("\n")).toHaveLength(3);
    expect(address.length).toBe(160);

    const pages = await extractPdfText(
      await draw({
        ...ONE_LINE_FIXTURE,
        payer: {
          name: "Åsa Öberg",
          address,
          personnummer: "19900101-1239",
        },
      }),
    );
    expect(pages).toHaveLength(1);
    const joined = (pages[0] ?? []).join(" ");
    expect(joined).toContain("Långa Allégatan 123");
    expect(joined).toContain("Byggnad Norra Entrén");
    expect(joined).toContain("191 37 Sollentuna");
    expect(joined).toContain("Personnummer: 19900101-1239");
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
    ["newline in payer name", { payer: { ...ONE_LINE_FIXTURE.payer, name: "Åsa\nÖberg" } }],
    ["newline in period label", { periodLabel: "Vårtermin\n2027" }],
    [
      "newline in line description",
      { lines: [{ ...ONE_LINE_FIXTURE.lines[0]!, description: "Avgift\nrad 2" }] },
    ],
    [
      "newline in recipient reference",
      { recipient: { ...ONE_LINE_FIXTURE.recipient, reference: "Ashok\nBommisetti" } },
    ],
  ])("throws unprintable_text instead of a blank glyph: %s", async (_name, patch) => {
    const err: unknown = await draw({ ...ONE_LINE_FIXTURE, ...patch }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReceiptPdfError);
    expect((err as ReceiptPdfError).code).toBe("unprintable_text");
  });

  it("has a layout for CURRENT_LAYOUT_VERSION (§7.2)", () => {
    expect(LAYOUTS[CURRENT_LAYOUT_VERSION]).toBeTypeOf("function");
  });
});

describe("layout v2", () => {
  const v2 = (s: Parameters<typeof drawReceiptPdf>[0]) => draw({ ...s, layoutVersion: 2 });

  it("is byte-identical when drawn twice", async () => {
    const [a, b] = [await v2(SIX_LINES_FIXTURE), await v2(SIX_LINES_FIXTURE)];
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it("prints ISO accounting date, single-space Moms 0%, and Swedish capitals", async () => {
    const [page] = await extractPdfText(await v2(ONE_LINE_FIXTURE));
    const text = (page ?? []).join("\n");
    expect(text).toContain("KVITTO");
    expect(text).toContain("N°: 20270001");
    expect(text).toContain("Datum: 2027-03-04");
    expect(text).toContain("Avser: Vårtermin 2027");
    expect(text).toContain("Moms 0%");
    expect(text).not.toContain("Moms    0%");
    expect(text).toContain("Betald");
    expect(text).toContain("1 330 kr");
    expect(text).toContain("Ö");
    expect(text).not.toContain("Sida");
  });

  it("paginates a 40-line receipt cleanly across 2 pages (`Sida 1 av 2` / `Sida 2 av 2`)", async () => {
    const bytes = await v2(FORTY_LINES_FIXTURE);
    const pages = await extractPdfText(bytes);
    const count = (await PDFDocument.load(bytes)).getPageCount();
    expect(count).toBe(2);
    expect(pages).toHaveLength(2);
    pages.forEach((strings, i) => {
      const last = i === count - 1;
      expect(strings, `page ${String(i + 1)} footer`).toContain(
        `Sida ${String(i + 1)} av ${String(count)}`,
      );
      expect(strings, `page ${String(i + 1)} header`).toContain("Beskrivning");
      expect(strings.filter((t) => t.startsWith("Drop-in")).length).toBeGreaterThan(0);
      expect(strings.includes("Betald")).toBe(last);
      expect(strings.includes("Totalt exkl moms")).toBe(last);
    });
    expect(pages.flat().filter((t) => t.startsWith("Drop-in"))).toEqual(
      FORTY_LINES_FIXTURE.lines.map((l) => l.description),
    );
  });

  it("keeps U+00A0 non-breaking spaces glued together when wrapping", async () => {
    const desc = `Medlemsavgift och träning ${"x".repeat(32)} 5\u00a0000\u00a0kr`;
    const [page] = await extractPdfText(
      await v2({
        ...ONE_LINE_FIXTURE,
        lines: [{ description: desc, unitPriceSek: 5000, quantity: 1, sumSek: 5000 }],
        totalSek: 5000,
      }),
    );
    expect((page ?? []).some((t) => t.includes("5\u00a0000\u00a0kr"))).toBe(true);
  });

  it("omits whitespace-only optional payer and recipient fields", async () => {
    const [page] = await extractPdfText(
      await v2({
        ...ONE_LINE_FIXTURE,
        payer: { name: "Åsa Öberg", address: "   ", personnummer: "   " },
        recipient: { ...ONE_LINE_FIXTURE.recipient, email: "   ", reference: "   " },
      }),
    );
    const text = (page ?? []).join("\n");
    expect(text).not.toContain("Personnummer");
    expect(text).not.toContain("E-post:");
    expect(text).not.toContain("Vår referens:");
  });

  it("renders totals cleanly when lines is empty", async () => {
    const [page] = await extractPdfText(
      await v2({
        ...ONE_LINE_FIXTURE,
        lines: [],
        totalSek: 0,
      }),
    );
    expect(page).toContain("Betald");
    expect(page).toContain("Totalt exkl moms");
  });

  it("scales extreme numeric cells instead of overflowing columns", async () => {
    const [page] = await extractPdfText(
      await v2({
        ...ONE_LINE_FIXTURE,
        lines: [
          {
            description: "Stor avgift",
            unitPriceSek: 1_000_000_000,
            quantity: 1,
            sumSek: 1_000_000_000,
          },
        ],
        totalSek: 1_000_000_000,
      }),
    );
    expect(page).toContain("1 000 000 000 kr");
  });
});
