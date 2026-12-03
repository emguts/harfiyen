// Subtitle quality check (src/lib/subtitleCheck.ts), without a model.
//
//   npx tsx tests/subtitleCheck.node.ts
//
// Exits non-zero on failure.

import type { Word } from "../src/engine";
import type { Cue } from "../src/lib/cues";
import { CHECK_PROFILES, checkCues, issueLabel } from "../src/lib/subtitleCheck";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n        ${detail}`}`);
  if (!ok) failed++;
}

const [standard, , kids] = CHECK_PROFILES;

/** A cue of `n` characters (one word per 5 characters) from `start` to `end`. */
function cue(start: number, end: number, n: number): Cue {
  const count = Math.max(1, Math.round(n / 5));
  const words: Word[] = Array.from({ length: count }, (_, i) => ({
    text: i === count - 1 ? "x".repeat(n - 5 * (count - 1)) : "abcd",
    start,
    end,
  }));
  return { start, end, first: 0, words };
}
const kinds = (cues: Cue[], p = standard) => checkCues(cues, p).map((i) => i.kinds.join("+")).join(",");

check("temiz altyazıda sorun yok", checkCues([cue(0, 3, 30)], standard).length === 0);
check("hızlı", kinds([cue(0, 2, 60)]) === "fast", kinds([cue(0, 2, 60)]));
check("kısa", kinds([cue(0, 0.4, 4)]) === "short", kinds([cue(0, 0.4, 4)]));
check("uzun", kinds([cue(0, 8, 40)]) === "long", kinds([cue(0, 8, 40)]));
{
  const r = checkCues([cue(0, 7, 100)], standard);
  check("100 karakter satır uzunluğunu aşar", r.length === 1 && r[0].kinds.includes("line"), kinds([cue(0, 7, 100)]));
}
{
  const r = checkCues([cue(0, 3, 30), cue(2.5, 5.5, 30), cue(5.55, 8.5, 30)], standard);
  check("çakışma", r[0]?.index === 0 && r[0].kinds.join() === "overlap", JSON.stringify(r.map((x) => x.kinds)));
  check("küçük boşluk", r[1]?.index === 1 && r[1].kinds.join() === "gap", JSON.stringify(r.map((x) => x.kinds)));
}
{
  const c = [cue(0, 2, 30)]; // 15 cps
  check("çocuk kuralı standardın kaçırdığını yakalar", checkCues(c, standard).length === 0 && checkCues(c, kids).length === 1);
}
{
  const [fast] = checkCues([cue(0, 2, 60)], standard);
  const [short] = checkCues([cue(0, 0.4, 4)], standard);
  check("bitişik altyazı sorun sayılmaz", checkCues([cue(0, 2, 20), cue(2, 4, 20)], standard).length === 0);
  const [gap] = checkCues([cue(0, 2, 20), cue(2.05, 4, 20)], standard);
  check("kr/sn etiketi", issueLabel(fast, "fast") === "30 kr/sn", issueLabel(fast, "fast"));
  check("süre etiketi virgüllü", issueLabel(short, "short") === "0,4 sn, kısa", issueLabel(short, "short"));
  check("boşluk etiketi", issueLabel(gap, "gap") === "Boşluk 50 ms", issueLabel(gap, "gap"));
}

{
  // Back-to-back cues whose times add up a hair past each other (rounding) do not overlap.
  const a: Cue = { start: 0, end: 2.0000000001, first: 0, words: [{ text: "merhaba dünya", start: 0, end: 2.0000000001 }] };
  const b: Cue = { start: 2, end: 4, first: 1, words: [{ text: "nasılsın bugün", start: 2, end: 4 }] };
  check("yuvarlama farkı çakışma sayılmaz", checkCues([a, b], CHECK_PROFILES[0]).length === 0);
}

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
