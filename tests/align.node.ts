// A pasted text timed from a transcription (src/lib/align.ts), without a model.
// Adapted from emguts/harfiyen.
//
//   npx tsx tests/align.node.ts
//
// Exits non-zero on failure.

import type { Word } from "../src/engine";
import { buildCues } from "../src/lib/cues";
import { alignWords, FRAME_SEC, trimSilence } from "../src/whisper/alignment";
import { WhisperTokenizer } from "../src/whisper/tokenizer";
import {
  alignText,
  applySpans,
  existingCues,
  looksLined,
  matchWords,
  placeByLines,
  planSpans,
  tapAlign,
  textLines,
  textUnits,
} from "../src/lib/align";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n        ${detail}`}`);
  if (!ok) failed++;
}

/** Words one after another, `step` seconds each, from `at`. */
const heard = (text: string, at = 0, step = 0.5): Word[] =>
  text.split(" ").map((t, i) => ({ text: t, start: at + i * step, end: at + (i + 1) * step - 0.05 }));
const lined = (h: Word[], text: string) => alignText(h, text, { lines: true }).words;

check(
  "satırlar",
  JSON.stringify(textLines("[Nakarat]\nbir iki üç\n\n(x2)\n♪ dört beş\r\n")) ===
    JSON.stringify([["bir", "iki", "üç"], ["dört", "beş"]]),
);
check("kısa satırlar satır sayılır", looksLined("bir iki üç\ndört beş altı\nyedi sekiz"));
check(
  "paragraf satır sayılmaz",
  !looksLined(
    "Bugün size uzun bir konuşma yapacağım ve bu konuşmada birçok konuya değineceğim, hepsini tek tek anlatacağım.\nİkinci paragraf da en az bunun kadar uzun olacak, çünkü anlatacak çok şey var ve vaktimiz de yeterli.",
  ),
);

// Misheard words still match by spelling; extra words Whisper repeats are skipped.
{
  const m = matchWords(["deniz", "kenarında", "bir", "ev"], ["denis", "kenarinda", "bir", "ev", "ev", "ev"]);
  check("yanlış duyulan kelime eşleşir", JSON.stringify(m) === "[0,1,2,3]", JSON.stringify(m));
}
{
  const m = matchWords(["gel", "gel"], ["şey", "gel", "gel", "bitti"]);
  check("baştaki ve sondaki fazlalık atlanır", JSON.stringify(m) === "[1,2]", JSON.stringify(m));
}

// Lines become caption lines; matched words keep their times.
{
  const h = heard("yollar uzun gece sessiz sabah uzak", 10);
  const out = lined(h, "Yollar uzun, gece sessiz\nSabah uzak");
  check("kelime sayısı", out.length === 6);
  check("satır başları", out.map((w) => !!w.cue).join() === "true,false,false,false,true,false");
  check("noktalama ve büyük harf metinden", out[1].text === "uzun," && out[4].text === "Sabah");
  check("eşleşen zaman korunur", out[3].start === h[3].start && out[5].end === h[5].end);
}

// Without lines, no caption lines are forced.
{
  const h = heard("yollar uzun gece sessiz sabah uzak", 10);
  const out = alignText(h, "Yollar uzun, gece sessiz\nSabah uzak", { lines: false }).words;
  check("satırsız: satır başı yok", out.every((w) => !w.cue));
}

// A word Whisper missed is placed between its neighbours, in order.
{
  const h = heard("rüzgar eser durmadan", 0, 1);
  const out = lined(h, "rüzgar hep eser durmadan");
  const ok = out[1].start >= out[0].end && out[1].end <= out[2].start + 1e-9;
  check("kaçırılan kelime araya yerleşir", ok, JSON.stringify(out));
}

// A line Whisper did not hear at all goes between its neighbours.
{
  const h = [...heard("ilk satır burada", 0), ...heard("son satır şurada", 30)];
  const out = lined(h, "ilk satır burada\nduyulmayan bir satır\nson satır şurada");
  const mid = out.slice(3, 6);
  const ok = mid[0].start >= out[2].end && mid[2].end < out[6].start;
  check("duyulmayan satır araya yerleşir", ok, JSON.stringify(mid));
}

// Times never go back.
{
  const h = heard("a b c d e f g h", 0, 0.3);
  const out = lined(h, "x a y b z\nc q r d\ne f g h s t");
  const ok = out.every((w, i) => w.end >= w.start && (i === 0 || w.start >= out[i - 1].start));
  check("zamanlar ileri gider", ok);
}

// A repeated intro line Whisper barely heard: the few short words it did hear
// must not pull every repeat into the first second.
{
  const intro = Array.from({ length: 8 }, () => "biz bu yolu hep birlikte yürüdük").join("\n");
  const h = [
    ...heard("biz bu", 0, 0.4),
    ...heard("kalbimiz hafif şimdi", 30, 0.6),
    ...heard("gece boyunca dans", 40, 0.6),
  ];
  const out = lined(h, `${intro}\nkalbimiz hafif şimdi\ngece boyunca dans`);
  const lastIntro = out[8 * 6 - 1];
  const verse = out[8 * 6];
  const lineStarts = out.filter((w) => w.cue).slice(0, 8).map((w) => w.start);
  const paced = lineStarts.every((t, n) => n === 0 || t - lineStarts[n - 1] > 2);
  check("tekrarlanan giriş sıkışmaz", paced && lastIntro.end <= verse.start, JSON.stringify(lineStarts));
  check("sonraki dize zamanını korur", verse.start === 30);
}

// A part not in the text (another language) sits between two lines: the
// unheard line follows the previous one at speaking pace, not spread over it.
{
  const h = [...heard("ilk satır burada", 0), ...heard("lorem ipsum dolor sit amet", 10), ...heard("son satır şurada", 30)];
  const out = lined(h, "ilk satır burada\nduyulmayan bir satır\nson satır şurada");
  check("başka dildeki kısmın üstüne yayılmaz", out[5].end < 10, JSON.stringify(out.slice(3, 6)));
}

// A long talk: matched block by block, every word in order, misheard words still placed.
{
  const vocab = ["deniz", "kenarında", "güneş", "batarken", "yürüdük", "konuştuk", "sustuk", "güldük", "baktık", "düşündük"];
  const said = Array.from({ length: 3000 }, (_, i) => `${vocab[i % vocab.length]}${Math.floor(i / vocab.length)}`);
  // Whisper misheard every seventh word and dropped every thirteenth.
  const h: Word[] = [];
  said.forEach((w, i) => {
    if (i % 13 === 5) return;
    h.push({ text: i % 7 === 3 ? w.replace("e", "a") : w, start: i * 0.4, end: i * 0.4 + 0.35 });
  });
  const t0 = performance.now();
  const t = alignText(h, said.join(" "), { lines: false });
  const ms = performance.now() - t0;
  const anchored = t.anchored.filter(Boolean).length;
  check("uzun metin: kelimelerin çoğu eşleşir", anchored > said.length * 0.9, `${anchored}/${said.length}`);
  check("uzun metin: zaman doğru", t.words[2000].start === 800, String(t.words[2000].start));
  check("uzun metin: hızlı", ms < 5000, `${Math.round(ms)} ms`);
}

// Caption styles break at aligned lines.
{
  const words: Word[] = [
    { text: "bir", start: 0, end: 0.3, cue: true },
    { text: "iki", start: 0.3, end: 0.6 },
    { text: "üç", start: 0.6, end: 0.9, cue: true },
    { text: "dört", start: 0.9, end: 1.2 },
  ];
  const cues = buildCues(words);
  check("altyazı satırda kırılır", cues.length === 2 && cues[1].words[0].text === "üç");
}

// Taps: each line starts where it was tapped; heard words inside it keep their times.
{
  const h = heard("mavi deniz uzakta", 12, 0.5);
  const t = tapAlign(h, "bir zamanlar burada\nmavi deniz uzakta\nson söz", [2, 12, 20], { lines: true });
  const w = t.words;
  check("dokunuş satır başı olur", w[0].start === 2 && w[3].start === 12 && w[6].start === 20);
  check("satır içi duyulan zamanı alır", w[4].start === h[1].start && t.anchored[4]);
  check("dokunulmayan kelime sıradaki satırı geçmez", w[2].end <= 12, JSON.stringify(w.slice(0, 3)));
  check("dokunuşta satır başı işaretli", w[0].cue === true && w[3].cue === true);
}
{
  const t = tapAlign([], "ilk satır\nikinci satır\nüçüncü satır", [1, 5], { lines: true });
  check("dokunulmayan satır sonrakine dizilir", t.words[4].start >= t.words[3].end && t.words[4].start < 9);
}
// Without lines, sentences are tapped.
{
  const units = textUnits("Bir iki üç. Dört beş!\nAltı yedi", false);
  check("satırsız: birimler cümleler", JSON.stringify(units) === JSON.stringify([["Bir", "iki", "üç."], ["Dört", "beş!"], ["Altı", "yedi"]]), JSON.stringify(units));
  const t = tapAlign([], "Bir iki üç. Dört beş!", [3, 8], { lines: false });
  check("satırsız: cümle dokunuşta başlar", t.words[0].start === 3 && t.words[3].start === 8 && t.words.every((w) => !w.cue));
}

// Audio spans: a few lines each, at most 30 s; an unmatched line looks between its neighbours.
{
  const words: Word[] = [
    { text: "a", start: 1, end: 1.5, cue: true },
    { text: "b", start: 1.5, end: 2 },
    { text: "c", start: 3, end: 3.5, cue: true },
    { text: "d", start: 50, end: 50.5, cue: true },
  ];
  const timing = { words, anchored: [true, true, false, true] };
  const spans = planSpans(timing, 60);
  const plan = spans.map((x) => [x.start, x.end, x.first, x.last].join(" ")).join(" | ");
  check("ses aralıkları", plan === "0 3 0 1 | 2 31 2 2 | 49 51.5 3 3", plan);
  check("aralık 30 saniyeyi geçmez", spans.every((x) => x.end - x.start <= 30));

  const ok = applySpans(timing, spans, [
    [
      { start: 1.1, end: 1.4 },
      { start: 1.6, end: 1.9 },
    ],
    [{ start: 8, end: 8.5 }],
    null,
  ]);
  check("sesten gelen zaman uygulanır", ok[0].start === 1.1 && ok[2].start === 8 && ok[3].start === 50);
  const far = applySpans(timing, spans, [
    [
      { start: 20, end: 20.4 },
      { start: 21, end: 21.4 },
    ],
    null,
    null,
  ]);
  check("kanıttan sapan aralık reddedilir", far[0].start === 1 && far[1].start === 1.5);
}

// Without caption lines, sentences stand in for lines.
{
  const words: Word[] = [
    { text: "Bir", start: 1, end: 1.5 },
    { text: "iki.", start: 1.5, end: 2 },
    { text: "Üç", start: 50, end: 50.5 },
    { text: "dört.", start: 50.5, end: 51 },
  ];
  const spans = planSpans({ words, anchored: [true, true, true, true] }, 60);
  check("satırsız: cümleler ayrı aralık", spans.length === 2 && spans[1].first === 2, JSON.stringify(spans));
}

let threw = false;
try {
  lined(heard("bir iki"), "\n\n");
} catch {
  threw = true;
}
check("boş metin hata verir", threw);

// placeByLines / existingCues tests
{
  // 1. Respects explicit `cue: true` boundaries and proportional word weights
  const explicit: Word[] = [
    { text: "One", start: 1, end: 2, cue: true },
    { text: "two", start: 2, end: 4 },
    { text: "Three", start: 5, end: 6, cue: true },
    { text: "four", start: 6, end: 7 },
  ];
  check("existingCues explicit sınırları korur", existingCues(explicit).length === 2);
  const placed = placeByLines(explicit, "Biri iki\nÜçüncüsü");
  check(
    "placeByLines kelime zamanlarını orantılı dağıtır ve cue ekler",
    placed.length === 3 &&
      placed[0].text === "Biri" &&
      placed[0].cue === true &&
      Math.abs(placed[0].start - 1) < 1e-9 &&
      Math.abs(placed[0].end - 2.6666666667) < 1e-6 &&
      placed[1].text === "iki" &&
      !placed[1].cue &&
      Math.abs(placed[1].start - placed[0].end) < 1e-9 &&
      Math.abs(placed[1].end - 4) < 1e-9 &&
      placed[2].text === "Üçüncüsü" &&
      placed[2].cue === true &&
      placed[2].start === 5 &&
      placed[2].end === 7,
    JSON.stringify(placed),
  );
}

{
  // 2. Uses READING_RULES cues when no explicit `cue: true` exists, and skips blanks/headers/notes
  const autoWords: Word[] = [
    { text: "Hello", start: 0, end: 0.4 },
    { text: "world", start: 0.4, end: 1.0 },
    { text: "How", start: 3.0, end: 3.4 },
    { text: "now", start: 3.4, end: 4.0 },
  ];
  const cues = existingCues(autoWords);
  check("existingCues duraklamadan satırları bulur", cues.length === 2, `len=${cues.length}`);
  const placed = placeByLines(autoWords, "[Nakarat]\n\nMerhaba dünya\n(x2)\n♪ Şimdi nasıl\n");
  check(
    "placeByLines başlıkları ve boş satırları atlar",
    placed.length === 4 &&
      placed[0].start === 0 &&
      placed[1].end === 1.0 &&
      placed[2].cue === true &&
      placed[2].start === 3.0 &&
      placed[3].end === 4.0,
    JSON.stringify(placed),
  );

  // 3. lines: false omits `cue: true`
  const unlined = placeByLines(autoWords, "Merhaba dünya\nŞimdi nasıl", { lines: false });
  check(
    "placeByLines lines:false cue işareti eklemez",
    unlined.every((w) => !w.cue) && unlined[0].start === 0 && unlined[3].end === 4.0,
  );

  // 4. Mismatched line count throws
  let mismatchThrew = false;
  try {
    placeByLines(autoWords, "Tek satır");
  } catch {
    mismatchThrew = true;
  }
  check("placeByLines satır sayısı uyuşmazsa hata verir", mismatchThrew);

  // 5. Header-only / blank text throws
  let emptyThrew = false;
  try {
    placeByLines(autoWords, "[Nakarat]\n\n(x2)\n");
  } catch {
    emptyThrew = true;
  }
  check("placeByLines boş/yalnızca başlıklı metinde hata verir", emptyThrew);
}

{
  // 6. Zero-duration cue stays monotonic
  const zeroCue: Word[] = [{ text: "Hi", start: 2, end: 2, cue: true }];
  const placed = placeByLines(zeroCue, "Selam sana");
  check(
    "placeByLines sıfır süreli satırda geçerli zaman üretir",
    placed.length === 2 &&
      placed.every((w) => w.start === 2 && w.end === 2 && Number.isFinite(w.start)),
    JSON.stringify(placed),
  );
}

// Whisper silence & line-boundary trimming (src/whisper/alignment.ts)
{
  const tok = new WhisperTokenizer({ "Ġone": 0, "Ġtwo": 1, "Ġthree": 2, "Ġfour": 3 });
  // Line 1: "one two" (0..0.4, 0.4..4.4 -> "two" stretched over 3.6s pause), Line 2: "three four" (4.4..4.8, 4.8..5.2)
  const frames = Int32Array.from([0, 20, 220, 240, 260]);
  const noLines = alignWords(tok, [0, 1, 2, 3], frames, 0);
  check("noktasız/satır bilgisiz eski davranış: 'two' uzar", noLines[1].end > 4);
  const withLines = alignWords(tok, [0, 1, 2, 3], frames, 0, { lineStarts: [true, false, true, false] });
  check(
    "satır sonu kırpılır, boşluk açılır",
    withLines[1].end < 1.5 && withLines[2].start === 4.4,
    JSON.stringify(withLines),
  );

  // Leading stretch on line start ("three" stretched from 0.8s to 4.4s)
  const framesLead = Int32Array.from([0, 20, 40, 220, 240]);
  const leadTrimmed = alignWords(tok, [0, 1, 2, 3], framesLead, 0, { lineStarts: [true, false, true, false] });
  check(
    "satır başı erken uzaması kırpılır",
    leadTrimmed[1].end === 0.8 && leadTrimmed[2].start > 3.5 && leadTrimmed[2].end === 4.4,
    JSON.stringify(leadTrimmed),
  );

  // Attention-guided tightening without punctuation or lineStarts
  const F = 260;
  const scores = new Float64Array(4 * F).fill(-0.5);
  // Word 2 ("three") has attention only at frames 205..218 (4.10..4.36s), even though DTW starts at frame 40 (0.8s)
  for (let f = 205; f <= 218; f++) scores[2 * F + f] = 2.0;
  const attTrimmed = alignWords(tok, [0, 1, 2, 3], framesLead, 0, { scores, framesCount: F });
  check(
    "dikkat eğrisi sessiz öne uzamayı kırpar",
    attTrimmed[2].start >= 3.9 && attTrimmed[2].start <= 4.1 && attTrimmed[2].end <= 4.4 + FRAME_SEC,
    JSON.stringify(attTrimmed[2]),
  );

  // trimSilence: trims silent lead/tail on separated vocals, keeps held note, leaves full-mix loud audio untouched
  const sr = 16000;
  const pcm = new Float32Array(sr * 6);
  // Active vocal at 1.0..1.5s and a held note at 3.0..4.6s
  for (let i = Math.round(sr * 1.0); i < Math.round(sr * 1.5); i++) pcm[i] = 0.25 * Math.sin(i * 0.1);
  for (let i = Math.round(sr * 3.0); i < Math.round(sr * 4.6); i++) pcm[i] = 0.25 * Math.sin(i * 0.1);
  const ws: Word[] = [
    { text: "a", start: 0.0, end: 2.8 },
    { text: "miiiind", start: 2.8, end: 5.8 },
  ];
  trimSilence(ws, pcm, 0, sr);
  check(
    "trimSilence baş-son sessizliği kırpar, uzun notayı korur",
    ws[0].start >= 0.9 && ws[0].end <= 1.65 && ws[1].start >= 2.9 && ws[1].end >= 4.5 && ws[1].end <= 4.75,
    JSON.stringify(ws),
  );

  // Full-mix loud audio: no false trimming
  const loud = new Float32Array(sr * 2);
  for (let i = 0; i < loud.length; i++) loud[i] = 0.2 * Math.sin(i * 0.1);
  const fullMix: Word[] = [{ text: "beat", start: 0.2, end: 1.4 }];
  trimSilence(fullMix, loud, 0, sr);
  check(
    "trimSilence gürültülü/enstrümantal miksi yanlışlıkla kesmez",
    fullMix[0].start === 0.2 && fullMix[0].end === 1.4,
    JSON.stringify(fullMix),
  );
}

// --- Regression tests for zero-duration, stretched cues, intra-line jumps, large gaps, and orphan trailing cues ---

// 1. Collapsed 0.00s / 0.02s cues in alignText expand into neighbor gap room and emit warnings
{
  const h: Word[] = [
    { text: "before", start: 196.8, end: 197.6 },
    { text: "after", start: 197.6, end: 197.6 },
    { text: "dark", start: 197.6, end: 197.6 },
    { text: "yeah", start: 202.1, end: 202.56 },
  ];
  const res = alignText(h, "before\nafter dark\nyeah", { lines: true });
  const l2 = res.words.slice(1, 3);
  const l3 = res.words[3];
  check(
    "alignText çökmüş 0.0s satırı komşu boşluğa genişletir",
    l2[1].end - l2[0].start >= 0.5 && l2[1].end < l3.start && l2[0].end > l2[0].start && l2[1].start >= l2[0].end,
    JSON.stringify(res.words),
  );
  check(
    "alignText çökmüş satır için zero_repaired uyarısı üretir",
    (res.warnings ?? []).some((w) => w.kind === "zero_repaired"),
    JSON.stringify(res.warnings),
  );
  check(
    "alignText kısa 0.46s son satırı da boşlukta uzatır",
    l3.end - l3.start >= 0.5,
    JSON.stringify(l3),
  );
}

// 2. Two consecutive collapsed cues at the same boundary (Daniel Caesar L28-29 style)
{
  const h: Word[] = [
    { text: "prev", start: 247.0, end: 248.0 },
    { text: "line", start: 248.0, end: 248.5 },
    { text: "first", start: 250.38, end: 250.38 },
    { text: "collapsed", start: 250.38, end: 250.38 },
    { text: "second", start: 250.38, end: 250.38 },
    { text: "collapsed", start: 250.38, end: 250.38 },
    { text: "next", start: 253.5, end: 254.5 },
  ];
  const res = alignText(h, "prev line\nfirst collapsed\nsecond collapsed\nnext", { lines: true });
  const c2Start = res.words[2].start;
  const c2End = res.words[3].end;
  const c3Start = res.words[4].start;
  const c3End = res.words[5].end;
  check(
    "ardışık iki 0.0s satır komşu boşlukları paylaşarak düzelir",
    c2Start >= 248.5 && c2End - c2Start >= 0.5 && c3Start >= c2End && c3End - c3Start >= 0.5 && c3End < 253.5,
    JSON.stringify(res.words),
  );
}

// 3. placeByLines repairs 0.00s / 0.02s cues when neighbor gap room exists in multi-cue input
{
  const existing: Word[] = [
    { text: "One", start: 64.0, end: 65.2, cue: true },
    { text: "Ooooh", start: 65.8, end: 65.8, cue: true },
    { text: "Ooooh", start: 136.78, end: 136.8, cue: true },
    { text: "Four", start: 140.0, end: 141.0, cue: true },
  ];
  const placed = placeByLines(existing, "Bir\nOoooh\nOoooh\nDört");
  check(
    "placeByLines çoklu satırda 0.00s ve 0.02s satırları boşluğa genişletir",
    placed[1].end - placed[1].start >= 0.5 &&
      placed[1].end < placed[2].start &&
      placed[2].end - placed[2].start >= 0.5 &&
      placed[2].end < placed[3].start,
    JSON.stringify(placed),
  );
}

// 4. Stretched >10s word, >10s intra-line jump, and >12s gap diagnostics in alignText
{
  // Stretched heard word (18s)
  const hStretched: Word[] = [
    { text: "sing", start: 10.0, end: 10.5 },
    { text: "forever", start: 10.5, end: 28.5 },
    { text: "again", start: 30.0, end: 30.8 },
  ];
  const resStretched = alignText(hStretched, "sing forever\nagain", { lines: true });
  check(
    "10 sn üzeri uzayan kelime sınırlandırılır ve uyarı verir",
    resStretched.words[1].end - resStretched.words[1].start <= 4.1 &&
      (resStretched.warnings ?? []).some((w) => w.kind === "stretched_clamped") &&
      (resStretched.warnings ?? []).some((w) => w.kind === "large_gap"),
    JSON.stringify(resStretched),
  );

  // Intra-line >10s jump (chorus word matched after 18s missed choir section)
  const hJump: Word[] = [
    { text: "take", start: 10.0, end: 10.3 },
    { text: "me", start: 10.3, end: 10.6 },
    { text: "to", start: 10.6, end: 10.9 },
    { text: "river", start: 29.0, end: 29.5 },
    { text: "now", start: 29.5, end: 30.0 },
  ];
  const resJump = alignText(hJump, "take me to river\nnow", { lines: true });
  const line1Dur = resJump.words[3].end - resJump.words[0].start;
  check(
    "aynı satırda 10 sn üzeri kopuk eşleşme düzeltilir",
    line1Dur < 5.0 &&
      (resJump.warnings ?? []).some((w) => w.kind === "intra_line_jump") &&
      (resJump.warnings ?? []).some((w) => w.kind === "large_gap"),
    JSON.stringify({ words: resJump.words, warnings: resJump.warnings }),
  );
}

// 5. alignWords prevents 0.00s / 0.02s DTW collapse and >10s middle word stretch
{
  const tok = new WhisperTokenizer({ "Ġone": 0, "Ġtwo": 1, "Ġthree": 2, "Ġfour": 3 });
  // Vertical DTW step: "two" has frames[1]===frames[2]===20 (0.00s), followed by gap until "three" at frame 100 (2.0s)
  const framesCollapsed = Int32Array.from([0, 20, 20, 100, 120]);
  const fixedCollapsed = alignWords(tok, [0, 1, 2, 3], framesCollapsed, 0, {
    lineStarts: [true, false, true, false],
  });
  check(
    "alignWords DTW 0.00s çökmesini boşlukta düzeltir",
    fixedCollapsed[1].end - fixedCollapsed[1].start >= 0.4 && fixedCollapsed[1].end < fixedCollapsed[2].start,
    JSON.stringify(fixedCollapsed),
  );

  // Middle word stretched >10s (16s) without lineStarts/punctuation is capped
  const framesLongMid = Int32Array.from([0, 20, 820, 840, 860]);
  const cappedMid = alignWords(tok, [0, 1, 2, 3], framesLongMid, 0);
  check(
    "alignWords 10 sn üzeri uzayan orta kelimeyi sınırlar",
    cappedMid[1].end - cappedMid[1].start < 5.0,
    JSON.stringify(cappedMid),
  );
}

// 6. buildCues prevents orphan 1-2 word trailing cues (<0.8s) mid-sentence
{
  const words: Word[] = [
    { text: "Bugün", start: 0.0, end: 0.5 },
    { text: "uzun", start: 0.5, end: 1.0 },
    { text: "yollardan", start: 1.0, end: 1.6 },
    { text: "geçip", start: 1.6, end: 2.1 },
    { text: "seninle", start: 2.1, end: 2.7 },
    { text: "birlikte", start: 2.7, end: 3.3 },
    { text: "buraya", start: 3.3, end: 3.9 },
    { text: "kadar", start: 3.9, end: 4.4 },
    { text: "geldik", start: 4.4, end: 4.85 },
    { text: "işte.", start: 4.85, end: 5.25 },
  ];
  // Under sade-like rules (maxDuration: 5, maxChars: 64), naive greedy puts "işte." alone for 0.40s.
  const cues = buildCues(words, { gap: 0.8, maxDuration: 5, maxChars: 64 });
  check(
    "buildCues cümle sonundaki 1 kelimelik <0.8s yetim satırı dengeler",
    cues.length === 2 &&
      cues[0].words.length >= 2 &&
      cues[1].words.length >= 2 &&
      cues[1].end - cues[1].start >= 0.8 &&
      cues[0].words.map((w) => w.text).join(" ").length <= 64 &&
      cues[1].words.map((w) => w.text).join(" ").length <= 64 &&
      cues[1].words[0].start === words[cues[1].first].start,
    JSON.stringify(cues.map((c) => ({ dur: +(c.end - c.start).toFixed(2), text: c.words.map((w) => w.text).join(" ") }))),
  );

  // Explicit `cue: true` boundaries are never merged/shifted by rebalancing
  const explicit = words.map((w, i) => (i === 0 || i === 9 ? { ...w, cue: true } : w));
  const explicitCues = buildCues(explicit, { gap: 0.8, maxDuration: 5, maxChars: 64 });
  check(
    "buildCues açık cue:true sınırını bozmaz",
    explicitCues.length === 2 && explicitCues[1].words.length === 1 && explicitCues[1].words[0].text === "işte.",
    JSON.stringify(explicitCues),
  );
}

// 7. applySpans repairs collapsed cues from audio span results
{
  const words: Word[] = [
    { text: "a", start: 1, end: 1.5, cue: true },
    { text: "b", start: 2, end: 2, cue: true },
    { text: "c", start: 6, end: 6.8, cue: true },
  ];
  const timing = { words, anchored: [true, false, true] };
  const spans = [
    { start: 0, end: 3, first: 0, last: 1 },
    { start: 5, end: 8, first: 2, last: 2 },
  ];
  const out = applySpans(timing, spans, [
    [
      { start: 1.0, end: 1.5 },
      { start: 1.5, end: 1.5 },
    ],
    [{ start: 6.0, end: 6.8 }],
  ]);
  check(
    "applySpans çökmüş 0.0s satırı boşluğa genişletir",
    out[1].end - out[1].start >= 0.5 && out[1].end < out[2].start,
    JSON.stringify(out),
  );
}

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
