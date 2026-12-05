// QA bundle composition report (I5 / issue #191). Plain node, no dependencies.
//
//   npx vite build --sourcemap true
//   node scripts/qa/bundle-report.ts [--files] [dir]      (Node 22.18+ strips the types)
//
// For every JS chunk in dist/client/assets it decodes the source map's `mappings`, attributes each
// generated (minified) byte span to the module that produced it, groups the modules, and gzips
// each group's attributed bytes. Group sizes are then scaled so they sum to the chunk's real gzip
// size (groups gzipped separately lose a little cross-group redundancy). Approximate, but far
// closer than gzipping unminified sourcesContent. `--files` groups by individual src file.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

interface SourceMap {
  readonly mappings: string;
  readonly sources: readonly string[];
}

const args = process.argv.slice(2);
const perFile = args.includes("--files");
const dir = args.find((a) => !a.startsWith("--")) ?? "dist/client/assets";
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const kb = (n: number) => (n / 1024).toFixed(1).padStart(7);

function groupOfModule(source: string): string {
  const nm = source.split("node_modules/");
  if (nm.length > 1) {
    const parts = (nm[nm.length - 1] ?? "").split("/");
    const pkg = parts[0]?.startsWith("@") ? `${parts[0]}/${parts[1] ?? ""}` : (parts[0] ?? "");
    if (["react", "react-dom", "scheduler"].includes(pkg)) return "react+react-dom";
    if (pkg.startsWith("@clerk/")) return "clerk";
    return `other: ${pkg}`;
  }
  const i = source.lastIndexOf("src/");
  const rel = i >= 0 ? source.slice(i) : source;
  if (rel.startsWith("src/domain/")) return "domain";
  if (rel.startsWith("src/app/routes/admin/"))
    return `app routes: admin/${rel.split("/")[4] ?? ""}`;
  if (rel.startsWith("src/app/routes/")) return `app routes: ${rel.split("/")[3] ?? ""}`;
  if (rel.startsWith("src/app/components/")) return "app components";
  if (rel.startsWith("src/app/")) return `app shell/lib: ${rel.split("/")[2] ?? ""}`;
  return `other: ${rel}`;
}

function groupOf(source: string): string {
  if (!perFile) return groupOfModule(source);
  const j = source.lastIndexOf("src/");
  return j >= 0 && !source.includes("node_modules") ? source.slice(j) : groupOfModule(source);
}

/** Decode a source map into [generatedOffset, sourceIndex] marks over the generated text. */
function attribute(code: string, map: SourceMap): [number, number][] {
  const lineStart: number[] = [];
  let off = 0;
  for (const l of code.split("\n")) {
    lineStart.push(off);
    off += l.length + 1;
  }
  const marks: [number, number][] = [];
  let src = 0;
  map.mappings.split(";").forEach((line, li) => {
    let gc = 0;
    for (const seg of line.split(",")) {
      if (!seg) continue;
      const v: number[] = [];
      let shift = 0;
      let val = 0;
      for (const ch of seg) {
        const d = B64.indexOf(ch);
        val += (d & 31) << shift;
        if (d & 32) shift += 5;
        else {
          v.push(val & 1 ? -(val >> 1) : val >> 1);
          val = 0;
          shift = 0;
        }
      }
      gc += v[0] ?? 0;
      if (v.length >= 4) {
        src += v[1] ?? 0;
        marks.push([(lineStart[li] ?? 0) + gc, src]);
      }
    }
  });
  return marks;
}

const all = readdirSync(dir);
const files = all.filter((f) => f.endsWith(".js") && all.includes(`${f}.map`));
const grand = new Map<string, number>();
for (const f of files) {
  const code = readFileSync(join(dir, f), "utf8");
  const map = JSON.parse(readFileSync(join(dir, `${f}.map`), "utf8")) as SourceMap;
  const real = gzipSync(code).length;
  const marks = attribute(code, map);
  const pieces = new Map<string, string>();
  marks.forEach(([start, s], i) => {
    const end = marks[i + 1]?.[0] ?? code.length;
    const g = groupOf(map.sources[s] ?? "unknown");
    pieces.set(g, (pieces.get(g) ?? "") + code.slice(start, end));
  });
  pieces.set("(unmapped glue)", code.slice(0, marks[0]?.[0] ?? code.length));
  const gz = new Map<string, number>();
  const raw = new Map<string, number>();
  let sum = 0;
  for (const [g, text] of pieces) {
    raw.set(g, Buffer.byteLength(text));
    const z = gzipSync(text).length;
    gz.set(g, z);
    sum += z;
  }
  console.log(`\n${f}  raw ${kb(code.length)} KB  gzip ${kb(real)} KB`);
  for (const [g, z] of [...gz].sort((a, b) => b[1] - a[1])) {
    const scaled = (z * real) / sum;
    console.log(`  ${g.padEnd(34)} raw ${kb(raw.get(g) ?? 0)}  gz~ ${kb(scaled)}`);
    grand.set(g, (grand.get(g) ?? 0) + scaled);
  }
}
const total = [...grand.values()].reduce((a, b) => a + b, 0);
console.log(`\nTOTAL gz~ ${kb(total)} KB across ${String(files.length)} chunks`);
