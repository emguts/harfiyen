// One-click subtitle fixes (src/lib/fixes.ts).
//
//   npx tsx tests/fixes.node.ts
//
// Exits non-zero on failure.

import type { Word } from "../src/engine";
import { applyFixes, type FixId } from "../src/lib/fixes";
import { CHECK_PROFILES } from "../src/lib/subtitleCheck";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n        ${detail}`}`);
  if (!ok) failed++;
}

const P = CHECK_PROFILES[0];
const w = (text: string, start: number, end: number, cue?: boolean): Word => (cue ? { text, start, end, cue } : { text, start, end });
const texts = (ws: Word[]) => ws.map((x) => x.text).join("|");
const fix = (ws: Word[], id: FixId, lang?: string) => applyFixes(ws, [id], P, lang);

{
  const ws = [w("  merhaba ", 0, 1, true), w("dün   gece", 1, 2), w("  ", 2, 2.1), w("tamam", 2.1, 3)];
  const r = fix(ws, "spaces");
  check("boşluklar temizlenir", texts(r.words) === "merhaba|dün gece|tamam" && r.counts.spaces === 3, texts(r.words));
  check("dokunulmayan kelime aynı kalır", r.words[2] === ws[3]);
}
{
  const ws = [w("bir", 0, 1, true), w(" ", 1, 1.1, true), w("iki", 1.1, 2)];
  const r = fix(ws, "spaces");
  check("boşalan satır başı bir sonrakine geçer", texts(r.words) === "bir|iki" && r.words[1].cue === true, JSON.stringify(r.words));
}
{
  const ws = [w("evet", 0, 1, true), w(",", 1, 1.2), w("tamam", 1.2, 2), w("(", 2, 2.1), w("not", 2.1, 3), w(")", 3, 3.1)];
  const r = fix(ws, "punct");
  check("noktalama öncekine eklenir", texts(r.words) === "evet,|tamam(not)" || texts(r.words) === "evet,|tamam|(not)", texts(r.words));
  check("bitiş zamanı uzar", r.words[0].end === 1.2);
}
{
  const ws = [w("evet", 0, 1, true), w("tamam", 1, 2), w("...", 2, 2.2, true), w("yok", 2.2, 3)];
  const r = fix(ws, "punct");
  check("satır başı noktalama kalkınca cue taşınır", texts(r.words) === "evet|tamam...|yok" && r.words[2].cue === true, JSON.stringify(r.words));
}
{
  const ws = [w("merhaba", 0, 1, true), w("dünya.", 1, 2), w("istanbul", 2, 3), w("ne?", 3, 4), w("ilk", 4, 5), w("12", 5, 6)];
  const r = fix(ws, "capital");
  check("cümle başı büyür", texts(r.words) === "Merhaba|dünya.|İstanbul|ne?|İlk|12", texts(r.words));
  check("sayıya dokunulmaz", r.words[5] === ws[5] && r.counts.capital === 3);
  const en = fix([w("it", 0, 1)], "capital", "en");
  check("İngilizcede I", en.words[0].text === "It");
}
{
  const ws = [w("a", 0, 1, true), w("b", 1, 2.5), w("c", 2, 3, true), w("d", 3, 4)];
  const r = fix(ws, "overlap");
  check("çakışma kapanır", r.words[1].end === 2 && r.counts.overlap === 1, JSON.stringify(r.words));
  const bad = fix([w("a", 0, 1, true), w("b", 1.0, 2.5), w("c", 1.02, 3, true)], "overlap");
  check("imkansızsa dokunulmaz", bad.counts.overlap === 0);
}
{
  const ws = [w("a", 0, 1, true), w("b", 1.04, 2, true), w("c", 3, 4, true)];
  const r = fix(ws, "gap");
  check("küçük boşluk kapanır", r.words[0].end === 1.04 && r.counts.gap === 1, JSON.stringify(r.words));
  check("büyük boşluk kalır", r.words[1] === ws[1]);
}
{
  const ws = [w("a", 0, 0.3, true), w("b", 1, 1.2, true), w("c", 1.3, 3, true), w("d", 5, 5.2, true)];
  const r = fix(ws, "short");
  check("kısa satır uzar", Math.abs(r.words[0].end - P.minDuration) < 1e-9, String(r.words[0].end));
  check("sonraki satırdan boşluk bırakılır", Math.abs(r.words[1].end - (1.3 - P.minGap)) < 1e-9, String(r.words[1].end));
  check("son satır uzar", Math.abs(r.words[3].end - (5 + P.minDuration)) < 1e-9);
  check("sayım", r.counts.short === 3);
}
{
  const ws = [w("Evet", 0, 1, true), w("tamam.", 1, 2)];
  const r = applyFixes(ws, ["spaces", "punct", "capital", "overlap", "short", "gap"], P);
  check("değişiklik yoksa aynı dizi", r.words === ws && Object.values(r.counts).every((n) => n === 0));
  const none = applyFixes([w(" x ", 0, 1)], [], P);
  check("hiç düzeltme seçilmezse aynı dizi", none.words.length === 1 && none.words[0].text === " x ");
}

{
  // 40 characters in 1 s (40 kr/sn) with room after: stays on until 17 kr/sn (40 / 17 ≈ 2.35 s).
  const text = "bu altyazı çok hızlı okunuyor gerçekten";
  const ws: Word[] = [
    { text, start: 0, end: 1, cue: true },
    { text: "sonraki", start: 10, end: 11, cue: true },
  ];
  const r = applyFixes(ws, ["fast"], P);
  check("hızlı: süre okuma hızına göre uzar", Math.abs(r.words[0].end - text.length / P.maxCps) < 1e-6, String(r.words[0].end));
  check("hızlı: sayılır", r.counts.fast === 1);
  const tight: Word[] = [
    { text, start: 0, end: 1, cue: true },
    { text: "sonraki", start: 1.5, end: 2, cue: true },
  ];
  const t2 = applyFixes(tight, ["fast"], P);
  check("hızlı: sonraki altyazıya boşluk bırakır", Math.abs(t2.words[0].end - (1.5 - P.minGap)) < 1e-6, String(t2.words[0].end));
  const slow: Word[] = [{ text: "kısa", start: 0, end: 2, cue: true }];
  check("hızlı: yavaş altyazıya dokunmaz", applyFixes(slow, ["fast"], P).words === slow);
}

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
