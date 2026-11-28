// Subtitle file formats: reading ASS, SBV, LRC, TTML and writing them back.
//
//   npx tsx tests/formats.node.ts
//
// Exits non-zero on failure.

import type { Word } from "../src/engine";
import type { Cue } from "../src/lib/cues";
import { importedCues } from "../src/lib/cues";
import { toAss, toLrc, toSbv, toSrt, toTtml, toVtt } from "../src/lib/exporters";
import { parseSubtitles } from "../src/lib/subtitles";
import { photoRect } from "../src/render/photoLayout";
import { toAss as toMcpAss, DEFAULT_CAPTIONS } from "../mcp/src/ass";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n        ${detail}`}`);
  if (!ok) failed++;
}

const near = (a: number, b: number, eps = 0.011) => Math.abs(a - b) <= eps;
/** First word of each cue: its start and the cue's text. */
const cuesOf = (ws: Word[]) => (importedCues(ws) ?? []).map((c) => ({ start: c.start, text: c.words.map((w) => w.text).join(" ") }));

function expectCues(name: string, ws: Word[], want: { start: number; text: string }[]) {
  const got = cuesOf(ws);
  const ok =
    got.length === want.length &&
    want.every((w, i) => near(got[i].start, w.start) && got[i].text === w.text) &&
    ws.filter((w) => w.cue).length === want.length;
  check(name, ok, JSON.stringify(got));
}

const WANT = [
  { start: 1.5, text: "Merhaba dünya, nasılsın?" },
  { start: 4, text: "İyiyim & sen?" },
];

expectCues(
  "ASS: sütunlar, etiketler, virgüllü metin",
  parseSubtitles(
    [
      "[Script Info]",
      "Title: x",
      "",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      "Dialogue: 0,0:00:01.50,0:00:03.00,Default,,0,0,0,,{\\an8\\i1}Merhaba dünya,\\Nnasılsın?",
      "Comment: 0,0:00:03.50,0:00:03.90,Default,,0,0,0,,not me",
      "Dialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,İyiyim\\h& sen?",
      "",
    ].join("\r\n"),
    "a.ass",
  ),
  WANT,
);

expectCues(
  "SBV",
  parseSubtitles("0:00:01.500,0:00:03.000\nMerhaba dünya,\nnasılsın?\n\n0:00:04.000,0:00:05.000\nİyiyim &amp; sen?\n", "a.sbv"),
  WANT,
);

{
  const ws = parseSubtitles("[ar:Biri]\n[ti:Şarkı]\n[00:01.50]Merhaba dünya, nasılsın?\n[00:04.00][00:08.00]İyiyim & sen?\n[00:10.00]\n", "a.lrc");
  const got = cuesOf(ws);
  check(
    "LRC: etiketler, çoklu zaman, meta yok sayılır",
    got.length === 3 && near(got[0].start, 1.5) && near(got[1].start, 4) && near(got[2].start, 8) && got[0].text === WANT[0].text,
    JSON.stringify(got),
  );
  check("LRC: satır sonrakinin başladığı yerde biter", near(ws.find((w) => w.text === "nasılsın?")!.end, 4, 0.001));
}
{
  const ws = parseSubtitles("[00:01.00]bir\n[00:03.00]iki", "a.lrc");
  check("LRC: son satır 4 sn sürer", near(ws[ws.length - 1].end, 7, 0.001), String(ws[ws.length - 1].end));
}

const TTML = `<?xml version="1.0"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ttp:frameRate="25">
<body><div>
<p begin="00:00:01.500" end="00:00:03.000">Merhaba dünya,<br/><span tts:color="red">nasılsın?</span></p>
<p begin="4s" dur="1000ms">İyiyim &amp; sen?</p>
<p begin="00:00:06:12" end="00:00:07:00">kare</p>
</div></body></tt>`;
{
  const ws = parseSubtitles(TTML, "a.ttml");
  const got = cuesOf(ws);
  check(
    "TTML: zamanlar (saat, s/ms, kare), br, etiketler, varlıklar",
    got.length === 3 && near(got[0].start, 1.5) && got[0].text === WANT[0].text && near(got[1].start, 4) && got[1].text === WANT[1].text && near(got[2].start, 6.48) && ws.filter((w) => w.cue).length === 3,
    JSON.stringify(got),
  );
  check("TTML: dur ile bitiş", near(ws.find((w) => w.text === "sen?")!.end, 5, 0.001));
}

// Round trips: export, parse back.
const words: Word[] = [
  { text: "Merhaba", start: 1.5, end: 2, cue: true },
  { text: "dünya,", start: 2, end: 2.6 },
  { text: "nasılsın?", start: 2.6, end: 3.2 },
  { text: "İyiyim", start: 3.7, end: 4.2, cue: true },
  { text: "&", start: 4.2, end: 4.4 },
  { text: "sen?", start: 4.4, end: 5 },
  { text: "Bu", start: 3725.123, end: 3726, cue: true },
  { text: "uzun bir şey", start: 3726, end: 3727 },
];
const cues: Cue[] = importedCues(words)!;
const wantCues = cues.map((c) => ({ start: c.start, text: c.words.map((w) => w.text).join(" ") }));
const style = { font: "Inter", size: 60, color: "#ffcc00", outline: "#000000", bold: true, position: "top" as const };

const trips: [string, string, string][] = [
  ["SBV", toSbv(cues), "x.sbv"],
  ["LRC", toLrc(cues), "x.lrc"],
  ["TTML", toTtml(cues, undefined, "tr"), "x.ttml"],
  ["ASS", toAss(cues, undefined, style), "x.ass"],
];
for (const [name, out, file] of trips) {
  const ws = parseSubtitles(out, file);
  const got = cuesOf(ws);
  const ok = got.length === wantCues.length && wantCues.every((w, i) => near(got[i].start, w.start) && got[i].text === w.text);
  check(`${name}: dışa aktar, geri oku`, ok, `${JSON.stringify(got)}\n${out}`);
}

{
  const ass = toAss(cues, undefined, style);
  check("ASS: üst hizalama, renk BGR, boyut", /Style: Default,Inter,60,&H0000CCFF,[^,]*,&H00000000,[^,]*,-1,.*,8,60,60,60,1/.test(ass) && ass.includes("PlayResY: 1080"), ass);
  check("ASS: iki satır \\N", toAss(importedCues(parseSubtitles("1\n00:00:00,000 --> 00:00:02,000\n" + "kelime ".repeat(10) + "\n", "a.srt"))!).includes("\\N"));
  const esc = toAss([{ start: 0, end: 1, first: 0, words: [{ text: "{a}", start: 0, end: 1, cue: true }] }]);
  check("ASS: süslü parantez kaçırılır", esc.includes("\\{a\\}"));
  check("ASS: kaçışlı parantez geri okunur", parseSubtitles(esc, "a.ass")[0].text === "{a}");
}
check("TTML: XML kaçışı ve <br/>", toTtml([{ start: 0, end: 1, first: 0, words: [{ text: "a&b", start: 0, end: 1, cue: true }, ...Array.from({ length: 12 }, () => ({ text: "kelime", start: 0, end: 1 }))] }]).match(/a&amp;b.*<br\/>/s) !== null);

// Rows broken in the file are kept as a hand-placed break (`br`) and written back the same way.
{
  const srt = "1\n00:00:00,000 --> 00:00:02,000\nBütün gün yataktayım,\nuyku yok\n";
  const ws = parseSubtitles(srt, "a.srt");
  check("SRT: satır kırılımı korunur", ws.findIndex((w) => w.br) === 3, JSON.stringify(ws.map((w) => [w.text, !!w.br])));
  check("SRT: kırılım geri yazılır", toSrt(importedCues(ws)!).includes("yataktayım,\nuyku yok"), toSrt(importedCues(ws)!));
  const ass = parseSubtitles("[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,bir iki\\Nüç dört\n", "a.ass");
  check("ASS: \\N kırılım olur", ass[2].br === true && !ass[1].br);
  const ttml = parseSubtitles('<tt><body><div><p begin="00:00:00.000" end="00:00:02.000">bir iki<br/>üç</p></div></body></tt>', "a.ttml");
  check("TTML: <br/> kırılım olur", ttml[2].br === true);
  const three = parseSubtitles("1\n00:00:00,000 --> 00:00:02,000\nbir\niki üç dört\nbeş\n", "a.srt");
  check("üç satırda tek kırılım kalır", three.filter((w) => w.br).length === 1);
  const one = parseSubtitles("1\n00:00:00,000 --> 00:00:02,000\ntek satır\n\n2\n00:00:02,000 --> 00:00:03,000\nsonraki\n", "a.srt");
  check("tek satırda kırılım yok", !one.some((w) => w.br));
  check("son kelime altyazının sonunda biter", one[1].end === 2 && one[2].start === 2);
}

// A line's own place and colours (`pos`, `color` on its words).
{
  const styled: Word[] = [
    { text: "Üstte", start: 0, end: 0.5, cue: true, pos: "top" },
    { text: "kırmızı", start: 0.5, end: 1, pos: "top", color: "#ff0000" },
    { text: "alt", start: 2, end: 3, cue: true },
  ];
  const c = importedCues(styled)!;
  const ass = toAss(c, undefined, { ...style, position: "bottom" });
  check("ASS: satır başına \\an8", ass.includes(",,{\\an8}Üstte "), ass);
  check("ASS: kelime rengi BGR, sonra stil rengine döner", ass.includes("{\\c&H0000FF&}kırmızı{\\c&H00CCFF&}"), ass);
  check("ASS: konumsuz satıra etiket yok", /,,alt$/m.test(ass));
  const srt = toSrt(c);
  check("SRT: {\\an8} ve <font color>", srt.includes('{\\an8}Üstte <font color="#ff0000">kırmızı</font>'), srt);
  check("VTT: line ayarı", toVtt(c).includes(" line:8%"));
  const back = parseSubtitles(srt, "a.srt");
  check("SRT: {\\an8} geri okunur", back[0].pos === "top" && back[1].pos === "top" && !back[2].pos && back[1].text === "kırmızı");
  const backAss = parseSubtitles(ass, "a.ass");
  check("ASS: {\\an8} geri okunur", backAss[0].pos === "top" && !backAss[2].pos, JSON.stringify(backAss));
  const named = toAss(importedCues([{ ...styled[0], speaker: 0 }, styled[1]])!, ["Ayşe {x}"]);
  check("ASS: konuşmacı adı kaçırılır, renk kelimede kalır", named.includes("Ayşe \\{x\\}: Üstte {\\c&H0000FF&}kırmızı"), named);
}

// SRT behaves as before.
{
  const ws = parseSubtitles(toSrt(cues), "x.srt");
  check("SRT hâlâ çalışır", cuesOf(ws).length === 3 && ws[0].cue === true);
  check("adsız çağrı SRT okur", parseSubtitles("1\n00:00:01,000 --> 00:00:02,000\nmerhaba\n")[0].text === "merhaba");
}
{
  let msg = "";
  try {
    parseSubtitles("hiçbir şey", "a.lrc");
  } catch (e) {
    msg = (e as Error).message;
  }
  check("boş dosyada okunur hata", msg.includes("okunabilir"));
}
{
  const defRect = photoRect(1080, 1920, 1000, 1000);
  const safeRect = photoRect(1080, 1920, 1000, 1000, 0.26);
  const compactRect = photoRect(1080, 1920, 1000, 1000, 0.26, 0.62);
  check("photoRect bottomMargin resmi yukarı çeker", safeRect.y + safeRect.h < defRect.y + defRect.h, JSON.stringify({ defRect, safeRect }));
  check("photoRect size görseli küçültür ve ortalar", compactRect.w < safeRect.w && Math.abs(compactRect.x * 2 + compactRect.w - 1080) < 1, JSON.stringify({ safeRect, compactRect }));
  const assDefault = toMcpAss([{ text: "test", start: 0, end: 1, cue: true }], undefined, 1080, 1920, { ...DEFAULT_CAPTIONS, position: "alt" });
  const assMargin = toMcpAss([{ text: "test", start: 0, end: 1, cue: true }], undefined, 1080, 1920, { ...DEFAULT_CAPTIONS, position: "alt", bottomMargin: 0.26 });
  check("MCP ASS: bottomMargin MarginV değerini uygular", assDefault.includes(",2,65,65,134,1") && assMargin.includes(",2,65,65,499,1"), assMargin);
}

if (failed) {
  console.log(`\n${failed} test başarısız`);
  process.exit(1);
}
console.log("\nTamam");
