// The project file (.harfiyen) and how a project is split for IndexedDB (src/lib/projectStore): the file keeps
// the waveform, bands and loudness; the stored record does not (they live in their own store).
//
//   npx tsx tests/projectFile.node.ts
//
// Exits non-zero on failure.

import type { CaptionSettings } from "../src/captions/style";
import {
  analysisChanged,
  projectAnalysis,
  projectFromFile,
  projectRecord,
  projectToFile,
  type Project,
} from "../src/lib/projectStore";

// The real defaults import font files node cannot load; the file format only copies settings through.
const DEFAULT_SETTINGS = { fontSize: 48, color: "#ffffff" } as unknown as CaptionSettings;

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `\n        ${detail}`}`);
  if (!ok) failed++;
}
const sameF32 = (a: Float32Array | undefined, b: Float32Array | undefined) =>
  (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((v, i) => v === b![i]);

const project: Project = {
  id: "p-1",
  name: "röportaj",
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
  live: false,
  method: "beam-lm",
  duration: 12.5,
  elapsed: 3.2,
  words: [
    { text: "Merhaba", start: 0.1234, end: 0.5, cue: true },
    { text: "dünya", start: 0.6, end: 1.0, cut: true },
  ],
  peaks: Float32Array.from([0, 0.25, 0.5, 1]),
  bands: Float32Array.from([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]),
  loudness: Float32Array.from([-20, -18.5]),
  settings: DEFAULT_SETTINGS,
  trim: { start: 1, end: 10 },
  media: { name: "röportaj.mp4", size: 1234, type: "video/mp4", lastModified: 1 },
  storage: "handle",
};

// ---- file roundtrip ----
{
  const text = projectToFile(project);
  const json = JSON.parse(text) as Record<string, unknown>;
  check("file keeps the format marker", json.format === "harfiyen-project" && json.version === 1);
  check("file carries peaks, bands, loudness as base64", ["peaks", "bands", "loudness"].every((k) => typeof json[k] === "string"));

  const back = projectFromFile(text, DEFAULT_SETTINGS);
  check("id and name survive", back.id === project.id && back.name === project.name);
  check("peaks survive", sameF32(back.peaks, project.peaks));
  check("bands survive", sameF32(back.bands, project.bands));
  check("loudness survives", sameF32(back.loudness, project.loudness));
  check("words survive (times rounded)", back.words.length === 2 && back.words[0].start === 0.123 && back.words[0].cue === true && back.words[1].cut === true);
  check("trim survives", back.trim?.start === 1 && back.trim?.end === 10);
  check("media is not stored with an imported file", back.storage === "none");
  const again = projectFromFile(projectToFile(back), DEFAULT_SETTINGS);
  check("second roundtrip is stable", projectToFile({ ...again, updatedAt: 0 }) === projectToFile({ ...back, updatedAt: 0 }));
}

// ---- older file without loudness ----
{
  const json = JSON.parse(projectToFile(project)) as Record<string, unknown>;
  delete json.loudness;
  const back = projectFromFile(JSON.stringify(json), DEFAULT_SETTINGS);
  check("file without loudness reads as empty loudness", back.loudness?.length === 0 && sameF32(back.peaks, project.peaks));
}

// ---- record / analysis split ----
{
  const record = projectRecord(project) as Record<string, unknown>;
  check("record has no peaks/bands/loudness", !("peaks" in record) && !("bands" in record) && !("loudness" in record));
  check("record keeps the rest", record.id === project.id && record.words === project.words && record.settings === project.settings);
  const a = projectAnalysis(project);
  check("analysis keeps the same arrays", a.peaks === project.peaks && a.bands === project.bands && a.loudness === project.loudness);
  check("analysis drops a missing loudness", !("loudness" in projectAnalysis({ ...project, loudness: undefined })));
}

// ---- when autosave rewrites the analysis ----
{
  const a = projectAnalysis(project);
  check("never written: write", analysisChanged(undefined, a));
  check("same arrays: skip", !analysisChanged(a, { ...a }));
  check("new peaks: write", analysisChanged(a, { ...a, peaks: Float32Array.from(a.peaks) }));
  check("new bands: write", analysisChanged(a, { ...a, bands: new Float32Array(3) }));
  check("new loudness: write", analysisChanged(a, { ...a, loudness: new Float32Array(2) }));
  check("missing vs empty loudness: skip", !analysisChanged({ ...a, loudness: undefined }, { ...a, loudness: new Float32Array(0) }));
}

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
