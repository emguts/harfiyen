// Hand-edited word times (src/lib/timing.ts), without a model. Adapted from emguts/harfiyen.
//
//   npx tsx tests/timing.node.ts
//
// Exits non-zero on failure.

import type { Word } from "../src/engine";
import { formatTime, moveSpan, offFrame, parseTime, retime, shiftAll, shiftSpan, snapToFrames, spanAt } from "../src/lib/timing";
import { quietNear } from "../src/lib/timelineEdit";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n        ${detail}`}`);
  if (!ok) failed++;
}

// Three lines of two words: 0-1, 2-3, 5-6 seconds.
const words: Word[] = [
  { text: "bir", start: 0, end: 0.5, cue: true },
  { text: "iki", start: 0.5, end: 1 },
  { text: "üç", start: 2, end: 2.5, cue: true },
  { text: "dört", start: 2.5, end: 3 },
  { text: "beş", start: 5, end: 5.5, cue: true },
  { text: "altı", start: 5.5, end: 6 },
];
const times = (ws: Word[]) => ws.map((w) => `${w.start}-${w.end}`).join(" ");

{
  const out = retime(words, 2, 2, 2.2, 4.2);
  check("satır yeni aralığa yerleşir", times(out.slice(2, 4)) === "2.2-3.2 3.2-4.2", times(out));
  check("diğer satırlar değişmez", out[0] === words[0] && out[4] === words[4]);
  check("metin ve satır başı korunur", out[2].text === "üç" && out[2].cue === true);
}
{
  const out = retime(words, 2, 2, 0.2, 7);
  check("komşuları geçmez", out[2].start === 1 && out[3].end === 5, times(out));
}
{
  const out = retime(words, 3, 1, 2.8, 3.5);
  check("tek kelime", out[3].start === 2.8 && out[3].end === 3.5, times(out));
  check("bitişik önceki kelime sınırı izler", out[2].start === 2 && out[2].end === 2.8, times(out));
}
{
  // Most transcribed words touch: a start must still move earlier, taking the boundary along.
  const out = retime(words, 3, 1, 2.3, 3);
  check("bitişik kelimede başlangıç geri alınır", out[3].start === 2.3 && out[2].end === 2.3, times(out));
  const tight = retime(words, 3, 1, 1, 3);
  check("önceki kelime en kısa süresinde durur", tight[2].start === 2 && tight[2].end === 2.05 && tight[3].start === 2.05, times(tight));
  const later = retime(words, 2, 1, 2, 2.7);
  check("bitişik sonraki kelime sınırı izler", later[2].end === 2.7 && later[3].start === 2.7 && later[3].end === 3, times(later));
  const gap = retime(words, 2, 1, 1.5, 2.5);
  check("aradaki boşluk korunur, önceki satır değişmez", gap[2].start === 1.5 && gap[1] === words[1], times(gap));
}
{
  const out = shiftSpan(words, 2, 2, 0.4);
  check("satır kayar, uzunluk aynı", times(out.slice(2, 4)) === "2.4-2.9 2.9-3.4", times(out));
  const far = shiftSpan(words, 2, 2, 10);
  check("kaydırma sonraki satırda durur", far[3].end === 5 && far[2].start === 4, times(far));
  const back = shiftSpan(words, 0, 2, -3);
  check("kaydırma sıfırın gerisine gitmez", back[0].start === 0);
}
{
  const out = shiftAll(words, 0.25);
  check("hepsi kayar", out[0].start === 0.25 && out[5].end === 6.25);
  const back = shiftAll(words, -1);
  check("toplu kaydırma sıfırda durur", back[0].start === 0 && back[5].end === 6);
}
{
  const a = spanAt(words, 2, 3);
  check("spanAt satırı bulur", a?.first === 2 && a.count === 2, JSON.stringify(a));
  const b = spanAt(words, 1.999, 3.0005);
  check("spanAt payı", b?.first === 2 && b.count === 2);
  check("spanAt boşsa null", spanAt(words, 3.2, 4.8) === null);
  const c = spanAt(words, 0, 6);
  check("spanAt hepsi", c?.first === 0 && c.count === 6);
  const d = spanAt(words, 2.5, 3);
  check("spanAt tek kelime", d?.first === 3 && d.count === 1);
}
check("zaman yazımı", formatTime(62.354) === "1:02.35" && formatTime(2.35) === "2.35", formatTime(62.354));
check(
  "zaman okuma",
  parseTime("1:02.35") === 62.35 && parseTime("62,5") === 62.5 && parseTime("1:02") === 62 && isNaN(parseTime("abc")),
);

{
  const w = (start: number, end: number): Word => ({ text: "x", start, end });
  // 25 fps: 0.51 -> 0.52 (13 frames), 1.0 stays.
  const a = [w(0.51, 1), w(1, 1.33)];
  check("kare dışı sayılır", offFrame(a, 25) === 2, String(offFrame(a, 25)));
  const s = snapToFrames(a, 25);
  check("25 fps karelere oturur", times(s) === "0.52-1 1-1.32", times(s));
  check("oturtunca kare dışı kalmaz", offFrame(s, 25) === 0);
  check("zaten karedeyse aynı dizi", snapToFrames(s, 25) === s);
  check("dokunulmayan kelime aynı kalır", snapToFrames([w(1, 2), w(2.01, 3)], 25)[0] !== undefined && (() => {
    const src = [w(1, 2), w(2.01, 3)];
    const o = snapToFrames(src, 25);
    return o[0] === src[0] && o[1] !== src[1];
  })());
  // 29.97 fps: frame 30 = 1.001 s.
  const f = 30000 / 1001;
  const b = snapToFrames([w(1, 2)], f);
  check("29,97 fps karesi", times(b) === "1.001-2.002", times(b));
  check("29,97 fps kare dışı yok", offFrame(b, f) === 0);
  // Never shorter than one frame, order kept.
  const c = snapToFrames([w(1, 1.01), w(1.01, 1.02)], 25);
  check("en az bir kare", c[0].end - c[0].start >= 0.04 - 1e-9 && c[1].end - c[1].start >= 0.04 - 1e-9, times(c));
  check("sıra korunur", c[1].start >= c[0].start, times(c));
  check("fps yoksa dokunmaz", snapToFrames(a, 0) === a && offFrame(a, 0) === 0);
}

// Two captions that touch (the first ends where the second starts), as on the timeline.
{
  const t: Word[] = [
    { text: "a", start: 0, end: 1, cue: true },
    { text: "b", start: 1, end: 2, cue: true },
  ];
  const joined = retime(t, 1, 1, 1.5, 2);
  check("bitişik: kelime düzenlemesinde komşu birlikte gelir", joined[0].end === 1.5);
  const alone = retime(t, 1, 1, 1.5, 2, false);
  check("bitişik: zaman çizelgesinde yalnız seçilen kırpılır", alone[0].end === 1 && alone[1].start === 1.5, JSON.stringify(alone));
  const first = retime(t, 0, 1, 0, 0.6, false);
  check("bitişik: öndekinin sonu kısalır, sonraki yerinde", first[0].end === 0.6 && first[1].start === 1);
  const into = retime(t, 0, 1, 0, 1.4, false);
  check("bitişik: komşunun üstüne uzamaz", into[0].end === 1 && into[1].start === 1);
  const moved = shiftSpan(t, 1, 1, -0.3, false);
  check("bitişik: kaydırma komşuya girmez", moved[1].start === 1 && moved[0].end === 1);

  // Moving a caption on the timeline: the neighbour it moves onto gives way, the other stays.
  const three: Word[] = [
    { text: "a", start: 0, end: 1, cue: true },
    { text: "b", start: 1, end: 2, cue: true },
    { text: "c", start: 2, end: 3, cue: true },
  ];
  const left = moveSpan(three, 1, 1, -0.4);
  check("taşı: sola, önceki kısalır, sonraki yerinde", left[1].start === 0.6 && left[1].end === 1.6 && left[0].end === 0.6 && left[2].start === 2, JSON.stringify(left));
  const right = moveSpan(three, 1, 1, 0.3);
  check("taşı: sağa, sonraki kısalır, önceki yerinde", right[1].start === 1.3 && right[2].start === 2.3 && right[0].end === 1, JSON.stringify(right));
  const far = moveSpan(three, 1, 1, -5);
  check("taşı: komşu en az MIN_SPAN kalır", far[0].end === 0.05 && far[1].start === 0.05 && far[1].end === 1.05, JSON.stringify(far));
  const atZero = moveSpan(three, 0, 1, -1);
  check("taşı: 0'dan önceye gitmez", atZero === three);
  const free: Word[] = [
    { text: "a", start: 0, end: 1, cue: true },
    { text: "b", start: 3, end: 4, cue: true },
  ];
  check("taşı: boşlukta komşuya dokunmaz", moveSpan(free, 1, 1, -1)[0].end === 1);
}

// A dragged caption edge settles on the quietest point within 0.15 s (peaks every 0.1 s).
{
  const peaks = new Float32Array([0.9, 0.8, 0.2, 0.7, 0.1, 0.6, 0.6, 0.9]);
  check("sessiz: en düşük tepeye yapışır", quietNear(0.35, peaks) === 0.4, String(quietNear(0.35, peaks)));
  check("sessiz: 0,15 sn dışına bakmaz", quietNear(0.12, peaks) === 0.2, String(quietNear(0.12, peaks)));
  check("sessiz: eşitlikte yakını seçer", Math.abs(quietNear(0.58, peaks) - 0.6) < 1e-9, String(quietNear(0.58, peaks)));
  check("sessiz: tepe yoksa yerinde kalır", quietNear(5, peaks) === 5);
}

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
