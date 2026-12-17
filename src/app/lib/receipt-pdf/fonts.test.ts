// @vitest-environment node
import fontkit from "@pdf-lib/fontkit";
import { describe, expect, it } from "vitest";

import { loadAssetsFromDisk } from "./test-support";

/** A missing glyph is drawn as a blank box without any error, so check the font itself. */
describe("Source Sans 3 (layout v1)", () => {
  it.each(["SourceSans3-Regular.ttf", "SourceSans3-Bold.ttf"])(
    "%s covers å ä ö Å Ä Ö é À ° and N°",
    async (file) => {
      const font = fontkit.create(Buffer.from(await loadAssetsFromDisk(`v1/fonts/${file}`)));
      for (const ch of "åäöÅÄÖéÀ°") {
        expect(font.hasGlyphForCodePoint(ch.codePointAt(0) ?? 0), ch).toBe(true);
      }
    },
  );

  it("ships the OFL licence next to the fonts and keeps the logo under 80 KB", async () => {
    expect((await loadAssetsFromDisk("v1/fonts/OFL.txt")).length).toBeGreaterThan(1000);
    expect((await loadAssetsFromDisk("v1/logo.png")).length).toBeLessThanOrEqual(80 * 1024);
  });
});
