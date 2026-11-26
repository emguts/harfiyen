// Find and replace in the transcript: plain, whole word and regex queries.
//
//   npx tsx tests/find.node.ts
//
// Exits non-zero on failure.

import type { Word } from "../src/engine";
import { compileQuery, findMatches, replaceMatches } from "../src/lib/find";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n        ${detail}`}`);
  if (!ok) failed++;
}

const ws = (s: string): Word[] => s.split(" ").map((text, i) => ({ text, start: i, end: i + 1 }));
const text = (w: Word[]) => w.map((x) => x.text).join(" ");

const w = ws("İstanbul'da 12 kedi ve 3 köpek var, Alim Ali'yi gördü");
check("düz: büyük/küçük harf ayırmaz", findMatches(w, "istanbul").length === 1);
check("tam kelime (eski imza)", findMatches(w, "ali", true).length === 1);
check("tam kelime (seçenek)", findMatches(w, "ali", { wholeWord: true }).length === 1);
check("regex: sayılar", findMatches(w, String.raw`\d+`, { regex: true }).length === 2);
const m = findMatches(w, String.raw`kedi ve \d`, { regex: true });
check("regex: kelimeler arası", m.length === 1 && m[0].first === 2 && m[0].last === 4, JSON.stringify(m));
check("regex: geçersiz ifade bir şey bulmaz", findMatches(w, "(", { regex: true }).length === 0);
check("regex: hata iletisi", typeof compileQuery("(", true) === "string");
check("regex: boş eşleşme atlanır", findMatches(w, "x*", { regex: true }).length === 0);
check("regex: tam kelime", findMatches(w, String.raw`al\w`, { regex: true, wholeWord: true }).length === 1);

const NUM = String.raw`(\d+) (\p{L}+)`;
const nums = findMatches(w, NUM, { regex: true });
const out = replaceMatches(w, nums, "$2 ($1)", "tr", NUM);
check("regex: $1 $2 grupları", text(out) === "İstanbul'da kedi (12) ve köpek (3) var, Alim Ali'yi gördü", text(out));
check("regex: $& ve $$", text(replaceMatches(w, findMatches(w, "kedi", { regex: true }), "$&$$", "tr", "kedi")).includes("kedi$"));
check("düz: $1 olduğu gibi kalır", text(replaceMatches(w, findMatches(w, "kedi"), "$1")).includes(" $1 "));
check("düz: büyük harf korunur", text(replaceMatches(w, findMatches(w, "alim"), "veli")).includes("Veli"));

// JavaScript folds I with i; Turkish pairs İ with i and I with ı.
check("regex: istanbul İstanbul'u bulur", findMatches(w, "istanbul", { regex: true }).length === 1);
check("regex: İSTANBUL da bulur", findMatches(w, "İSTANBUL", { regex: true }).length === 1);
const dotless: Word[] = [{ text: "IŞIK", start: 0, end: 1 }];
check("regex: ışık IŞIK'ı bulur", findMatches(dotless, "ışık", { regex: true }).length === 1);
check("regex: işik IŞIK'ı bulmaz", findMatches(dotless, "işik", { regex: true }).length === 0);
check("regex: İngilizcede I = i", findMatches(dotless, "işik", { regex: true }, "en").length === 1 && findMatches([{ text: "Ink", start: 0, end: 1 }], "ink", { regex: true }, "en").length === 1);
const IST = "(ist)anbul";
const ist = replaceMatches(w, findMatches(w, IST, { regex: true }), "$1", "tr", IST);
check("regex: grup yazıldığı gibi gelir", text(ist).startsWith("İst'da"), text(ist));

if (failed) {
  console.log(`\n${failed} test başarısız`);
  process.exit(1);
}
console.log("\nTamam");
