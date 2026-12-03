// Pairing source lines with translation words (src/lib/translation.ts), without a model.
//
//   npx tsx tests/pairLines.node.ts
//
// Exits non-zero on failure.

import type { Word } from "../src/engine";
import { pairLines } from "../src/lib/translation";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n        ${detail}`}`);
  if (!ok) failed++;
}

// Three source lines: 0-1, 2-3, 5-6 seconds.
const source: Word[] = [
  { text: "bir", start: 0, end: 0.5, cue: true },
  { text: "iki", start: 0.5, end: 1 },
  { text: "üç", start: 2, end: 2.5, cue: true },
  { text: "dört", start: 2.5, end: 3 },
  { text: "beş", start: 5, end: 5.5, cue: true },
  { text: "altı", start: 5.5, end: 6 },
];
const w = (text: string, start: number, end: number): Word => ({ text, start, end });
const sum = (p: ReturnType<typeof pairLines>) => p.map((x) => `${x.first}+${x.count}`).join(" ");

{
  const target = [w("one", 0, 0.5), w("two", 0.5, 1), w("three", 2, 3), w("five", 5, 6)];
  const p = pairLines(source, target);
  check("her satıra kendi kelimeleri", p.length === 3 && sum(p) === "0+2 2+1 3+1", sum(p));
}
{
  const target = [w("one", 0, 1), w("five", 5, 6)];
  const p = pairLines(source, target);
  check("boş satır araya eklenecek yeri gösterir", sum(p) === "0+1 1+0 1+1", sum(p));
}
{
  const target = [w("x", -2, -1), w("y", 7, 8)];
  const p = pairLines(source, target);
  check("ilk satırdan önce ilk satıra, sondan sonra sona", sum(p) === "0+1 1+0 1+1", sum(p));
}
{
  // Midpoint 1.9 is still in line 1 (next line starts at 2).
  const target = [w("a", 1.8, 2.0), w("b", 2.2, 2.4)];
  const p = pairLines(source, target);
  check("orta nokta belirler", sum(p) === "0+1 1+1 2+0", sum(p));
}
{
  const p = pairLines(source, []);
  check("çeviri yoksa hepsi boş", sum(p) === "0+0 0+0 0+0", sum(p));
  check("kaynak yoksa satır yok", pairLines([], [w("a", 0, 1)]).length === 0);
}

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
