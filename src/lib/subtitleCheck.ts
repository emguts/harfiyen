import type { Cue } from "./cues";
import { cueText } from "./cues";
import { cueRows, lead } from "./exporters";

export type CheckProfileId = "standard" | "fast" | "kids";

/** The limits a subtitle is held to. */
export interface CheckProfile {
  id: CheckProfileId;
  name: string;
  /** Reading speed, characters per second. */
  maxCps: number;
  /** Shortest and longest time a cue stays on screen, seconds. */
  minDuration: number;
  maxDuration: number;
  /** Longest line, characters. */
  maxLine: number;
  /** Least gap between two cues, seconds. */
  minGap: number;
}

export const CHECK_PROFILES: CheckProfile[] = [
  { id: "standard", name: "Standart", maxCps: 17, minDuration: 0.833, maxDuration: 7, maxLine: 42, minGap: 0.083 },
  { id: "fast", name: "Rahat", maxCps: 20, minDuration: 0.7, maxDuration: 7, maxLine: 42, minGap: 0.083 },
  { id: "kids", name: "Çocuk", maxCps: 13, minDuration: 1.2, maxDuration: 7, maxLine: 37, minGap: 0.083 },
];

export type IssueKind = "fast" | "short" | "long" | "line" | "gap" | "overlap";

export interface CueIssue {
  /** Position in the checked cues. */
  index: number;
  cue: Cue;
  kinds: IssueKind[];
  /** Characters per second, spaces included. */
  cps: number;
  duration: number;
  longestLine: number;
  lines: number;
  /** Seconds to the next cue (negative: overlap); null for the last. */
  gapAfter: number | null;
}

/** The cues (in order) that break at least one rule of `profile`. Cues are as SRT/VTT export would write them. */
export function checkCues(cues: Cue[], profile: CheckProfile, speakers?: string[]): CueIssue[] {
  const out: CueIssue[] = [];
  cues.forEach((cue, i) => {
    const name = lead(cues, i, speakers);
    const text = name + cueText(cue);
    // Split as the export splits (a hand-placed break, else balanced at 42), then hold each line to the profile's limit.
    const lines = cueRows(cue, name).split("\n");
    const duration = cue.end - cue.start;
    const cps = text.length / Math.max(duration, 0.001);
    const longestLine = Math.max(...lines.map((l) => l.length));
    const next = cues[i + 1];
    const gapAfter = next ? next.start - cue.end : null;
    const kinds: IssueKind[] = [];
    if (cps > profile.maxCps) kinds.push("fast");
    if (duration < profile.minDuration) kinds.push("short");
    if (duration > profile.maxDuration) kinds.push("long");
    if (longestLine > profile.maxLine || lines.length > 2) kinds.push("line");
    // Within a millisecond counts as back to back: imported times add up with rounding errors.
    if (gapAfter !== null && gapAfter < -0.001) kinds.push("overlap");
    // Back-to-back cues (no gap at all) are chained on purpose; only a sliver of a gap flickers.
    else if (gapAfter !== null && gapAfter > 0.001 && gapAfter < profile.minGap) kinds.push("gap");
    if (kinds.length) out.push({ index: i, cue, kinds, cps, duration, longestLine, lines: lines.length, gapAfter });
  });
  return out;
}

const dec = (n: number) => n.toFixed(1).replace(".", ",");

/** A short Turkish label for one problem of a cue. */
export function issueLabel(i: CueIssue, kind: IssueKind): string {
  switch (kind) {
    case "fast":
      return `${Math.round(i.cps)} kr/sn`;
    case "short":
      return `${dec(i.duration)} sn, kısa`;
    case "long":
      return `${dec(i.duration)} sn, uzun`;
    case "line":
      return i.lines > 2 ? `${i.lines} satır` : `${i.longestLine} karakter`;
    case "gap":
      return `Boşluk ${Math.round((i.gapAfter ?? 0) * 1000)} ms`;
    case "overlap":
      return "Çakışıyor";
  }
}
