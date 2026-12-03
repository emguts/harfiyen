// Splitting and merging lines by hand (src/lib/lines.ts), without a model.
//
//   npx tsx tests/lines.node.ts
//
// Exits non-zero on failure.

import type { Word } from "../src/engine";
import { importedCues } from "../src/lib/cues";
import { materializeLines, joinAt, mergeWithNext, resetLines, splitAt, toggleBreak } from "../src/lib/lines";
import { buildCues as cuesOf } from "../src/lib/cues";
import { cueRows } from "../src/lib/exporters";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n        ${detail}`}`);
  if (!ok) failed++;
}

// Two bursts of three words, a long pause between them.
const mk = (): Word[] => [
  { text: "bir", start: 0, end: 0.5 },
  { text: "iki", start: 0.5, end: 1 },
  { text: "üç", start: 1, end: 1.5 },
  { text: "dört", start: 5, end: 5.5 },
  { text: "beş", start: 5.5, end: 6 },
  { text: "altı", start: 6, end: 6.5 },
];
const starts = (ws: Word[]) => ws.flatMap((w, i) => (w.cue ? [i] : [])).join(",");

{
  const words = mk();
  const m = materializeLines(words);
  check("otomatik satırların ilk kelimesi işaretlenir", starts(m) === "0,3", starts(m));
  check("girdi değişmez", !words.some((w) => w.cue));
  check("dokunulmayan kelimeler aynı nesne", m[1] === words[1] && m[4] === words[4]);
  const again = materializeLines(m);
  check("işaretliyse aynen döner", again === m);
}
{
  const words = mk();
  const s = splitAt(words, 2);
  check("böl: yeni satır başı", starts(s) === "0,2,3", starts(s));
  check("böl: dokunulmayan kelimeler aynı nesne", s[1] === words[1] && s[4] === words[4] && s[5] === words[5]);
  check("böl: importedCues üç satır", importedCues(s)?.length === 3);
  check("ilk kelimede etkisiz", splitAt(words, 0) === words);
  const t = splitAt(s, 2);
  check("zaten satır başıysa aynen", t === s);
}
{
  const s = splitAt(mk(), 2);
  const m = mergeWithNext(s, 0);
  check("birleştir: sonraki satır başı kalkar", starts(m) === "0,3", starts(m));
  check("birleştir: cue özelliği silinir", !("cue" in m[2]));
  const last = mergeWithNext(s, 3);
  check("son satırda etkisiz", last === s);
  const auto = mergeWithNext(mk(), 0);
  check("otomatik satırlar birleşir", starts(auto) === "0" && importedCues(auto)?.length === 1, starts(auto));
}
{
  const words = mk().map((w, i) => ({ ...w, speaker: i < 3 ? 0 : 1 }));
  const m = mergeWithNext(words, 0);
  check("farklı konuşmacıda birleştirme reddedilir", m === words);
  const ok = mergeWithNext(mk().map((w) => ({ ...w, speaker: 0 })), 0);
  check("aynı konuşmacıda birleşir", starts(ok) === "0");
}
{
  const r = resetLines(splitAt(mk(), 2));
  check("sıfırla: hiç cue kalmaz", !r.some((w) => "cue" in w));
  const plain = mk();
  check("sıfırla: cue yoksa aynen", resetLines(plain) === plain);
}

{
  const s = splitAt(mk(), 2);
  const j = joinAt(s, 2);
  check("joinAt: sınır kalkar", !j[2].cue, starts(j));
  check("joinAt: sınır yoksa aynen", joinAt(j, 1) === j);
  const sp = splitAt(mk().map((w, i) => ({ ...w, speaker: i < 2 ? 0 : 1 })), 2);
  check("joinAt: konuşmacılar arası birleşmez", joinAt(sp, 2) === sp);
}

{
  const b = toggleBreak(mk(), 1);
  check("kırılım: kelimeye br konur", !!b[1].br && !b[0].br);
  check("kırılım: satırın ilk kelimesinde bir şey olmaz", toggleBreak(mk(), 0) === mk() || !toggleBreak(mk(), 0).some((w) => w.br));
  const moved = toggleBreak(b, 2);
  check("kırılım: altyazıda tek kırılım kalır", !moved[1].br && !!moved[2].br);
  check("kırılım: ikinci kez kaldırır", !toggleBreak(b, 1)[1].br);
  check("kırılım: dışa aktarmada orada bölünür", cueRows(cuesOf(b)[0]) === "bir\niki üç",JSON.stringify(cueRows(cuesOf(b)[0])));
  check("kırılım: sıfırla kaldırır", !resetLines(b).some((w) => w.br));
}

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
