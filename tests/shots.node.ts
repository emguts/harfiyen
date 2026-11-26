// Shot-change detection and snapping (src/lib/shots.ts), without a video.
//
//   npx tsx tests/shots.node.ts
//
// Exits non-zero on failure.

import type { Word } from "../src/engine";
import { CutDetector, frameDiff, grey, snapToShots } from "../src/lib/shots";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n        ${detail}`}`);
  if (!ok) failed++;
}

{
  check("fark: aynı kareler 0", frameDiff(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])) === 0);
  check("fark: ortalama mutlak fark", frameDiff(new Uint8Array([0, 10]), new Uint8Array([10, 0])) === 10);
  const g = grey(new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255]));
  check("gri: beyaz ve siyah", g[0] >= 254 && g[1] === 0, String([...g]));
}

{
  // 25 fps: a little noise, a cut at 2 s, a fast pan (high but steady) from 4 s, another cut at 6 s.
  const det = new CutDetector();
  const found: number[] = [];
  for (let f = 1; f < 200; f++) {
    const t = f / 25;
    let d = 1 + (f % 3);
    if (t >= 4 && t < 6) d = 18 + (f % 4);
    if (f === 50 || f === 150) d = 90;
    if (det.push(t, d)) found.push(t);
  }
  check("kesmeler bulunur, kaydırma kesme sayılmaz", found.join() === "2,6", found.join());
}

{
  const det = new CutDetector();
  const found: number[] = [];
  // Two jumps 0.2 s apart (a flash): one cut.
  for (let f = 1; f < 100; f++) {
    const t = f / 25;
    const d = f === 40 || f === 45 ? 80 : 2;
    if (det.push(t, d)) found.push(t);
  }
  check("birbirine çok yakın sıçramalar tek kesme", found.length === 1, found.join());
}

const mk = (): Word[] => [
  { text: "bir", start: 1.1, end: 1.5, cue: true },
  { text: "iki", start: 1.5, end: 2.9 },
  { text: "üç", start: 4.0, end: 4.5, cue: true },
  { text: "dört", start: 4.5, end: 5.2 },
];

{
  const r = snapToShots(mk(), [1.0, 3.0, 5.0]);
  check("başlangıç kesmeye çekilir", r.words[0].start === 1.0, String(r.words[0].start));
  check("bitiş kesmeye uzar", r.words[1].end === 3.0, String(r.words[1].end));
  check("bitiş kesmeye geri çekilir", r.words[3].end === 5.0, String(r.words[3].end));
  check("pencere dışındaki başlangıç kalır", r.words[2].start === 4.0);
  check("sayı", r.count === 3, String(r.count));
}

{
  const w = mk();
  check("kesme yoksa aynı dizi", snapToShots(w, []).words === w);
  check("yakında kesme yoksa aynı dizi", snapToShots(w, [10]).words === w);
}

{
  // A cut between two subtitles close together: the first ends and the second starts on it.
  const w: Word[] = [
    { text: "a", start: 0, end: 1.95, cue: true },
    { text: "b", start: 2.0, end: 2.5, cue: true },
  ];
  const r = snapToShots(w, [1.8]);
  check("iki altyazı aynı kesmede buluşur", r.words[0].end === 1.8 && r.words[1].start === 1.8, `${r.words[0].end} ${r.words[1].start}`);
  // With the first one's end out of reach, the second's start stops at it.
  const far = snapToShots(w, [1.8], 0.21);
  check("başlangıç önceki kelimenin sonunu geçmez", far.words[1].start === 1.8 || far.words[1].start >= far.words[0].end, `${far.words[0].end} ${far.words[1].start}`);
}

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
