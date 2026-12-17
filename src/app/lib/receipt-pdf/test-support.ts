/// <reference types="node" />
/**
 * Test-only helpers for the receipt PDF engine (never imported by shipped code):
 * - `loadAssetsFromDisk` is the Node implementation of the `AssetLoader` seam; the browser reads
 *   the same files from `/receipts/v{N}/...` over HTTP;
 * - `extractPdfText` reads the text back out of a PDF, page by page, through each font's
 *   ToUnicode map (the embedded subset fonts only carry glyph ids).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFStream,
  decodePDFRawStream,
} from "pdf-lib";

import type { AssetLoader } from "./assets";

const PUBLIC_DIR = fileURLToPath(new URL("../../../../public/receipts/", import.meta.url));

function bytesOf(relativePath: string): Uint8Array {
  return new Uint8Array(readFileSync(PUBLIC_DIR + relativePath));
}

/** Same files the browser fetches from `/receipts/v{N}/...`, read straight from `public/`. */
export const loadAssetsFromDisk: AssetLoader = (layoutVersion) => {
  const dir = `v${String(layoutVersion)}`;
  return Promise.resolve({
    fontRegular: bytesOf(`${dir}/fonts/SourceSans3-Regular.ttf`),
    fontBold: bytesOf(`${dir}/fonts/SourceSans3-Bold.ttf`),
    logoPng: bytesOf(`${dir}/logo.png`),
  });
};

function decodeStream(stream: PDFStream): string {
  const raw =
    stream instanceof PDFRawStream ? decodePDFRawStream(stream).decode() : stream.getContents();
  return Buffer.from(raw).toString("latin1");
}

/** `<0001> <00E5>` pairs from a ToUnicode CMap: glyph id → text. */
function parseToUnicode(cmap: string): Map<string, string> {
  const map = new Map<string, string>();
  const pair = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
  const body = cmap.slice(cmap.indexOf("beginbfchar"), cmap.indexOf("endbfchar"));
  for (let m = pair.exec(body); m; m = pair.exec(body)) {
    const [, glyph = "", unicode = ""] = m;
    let text = "";
    for (let i = 0; i < unicode.length; i += 4) {
      text += String.fromCharCode(parseInt(unicode.slice(i, i + 4), 16));
    }
    map.set(glyph.toLowerCase(), text);
  }
  return map;
}

/** One entry per page, one string per shown-text operation (`<glyphs> Tj`) in drawing order. */
export async function extractPdfText(bytes: Uint8Array): Promise<string[][]> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const pages: string[][] = [];
  for (const page of doc.getPages()) {
    const fonts = new Map<string, Map<string, string>>();
    const fontDict = page.node.Resources()?.lookupMaybe(PDFName.of("Font"), PDFDict);
    for (const [name] of fontDict?.entries() ?? []) {
      const font = fontDict?.lookup(name, PDFDict);
      const toUnicode = font?.lookupMaybe(PDFName.of("ToUnicode"), PDFStream);
      if (toUnicode) fonts.set(name.decodeText(), parseToUnicode(decodeStream(toUnicode)));
    }

    const contents = page.node.Contents();
    const streams =
      contents instanceof PDFArray
        ? contents.asArray().map((ref) => doc.context.lookup(ref, PDFStream))
        : contents
          ? [contents]
          : [];
    const content = streams.map(decodeStream).join("\n");

    const strings: string[] = [];
    let current = new Map<string, string>();
    const token = /\/(\S+)\s+[\d.]+\s+Tf|<([0-9a-fA-F]+)>\s*Tj/g;
    for (let m = token.exec(content); m; m = token.exec(content)) {
      const [, fontName, glyphs] = m;
      if (fontName) {
        current = fonts.get(fontName) ?? new Map<string, string>();
      } else if (glyphs) {
        let text = "";
        for (let i = 0; i < glyphs.length; i += 4) {
          text += current.get(glyphs.slice(i, i + 4).toLowerCase()) ?? "\uFFFD";
        }
        strings.push(text);
      }
    }
    pages.push(strings);
  }
  return pages;
}
