import { useEffect, useMemo, useRef, useState } from "react";
import { FIXES, type FixId } from "../lib/fixes";
import { cueText, type Cue } from "../lib/cues";
import { clock } from "../lib/format";
import {
  CHECK_PROFILES,
  checkCues,
  issueLabel,
  type CheckProfileId,
  type IssueKind,
} from "../lib/subtitleCheck";
import { OPT, OPT_TEXT, OPT_TITLE, Select, type Option } from "./Select";
import { Button, Hint, Row, RowLabel, Section } from "./ui";

const PROFILE_KEY = "harfiyen.checkProfile";
/** Most rows drawn; the rest are counted. */
const MAX_ROWS = 200;
/** Problems worth the warning colour; the others are muted. */
const LOUD: IssueKind[] = ["fast", "overlap", "line"];

const OPTIONS: Option<CheckProfileId>[] = CHECK_PROFILES.map((p) => ({
  value: p.id,
  label: `${p.name} · ${p.maxCps} kr/sn`,
}));

const FIXES_KEY = "harfiyen.fixes";
// The fixes there were when the choice was saved: one added since is on until it is turned off.
const FIXES_KNOWN_KEY = "harfiyen.fixesKnown";
// What there was before FIXES_KNOWN_KEY was kept.
const FIRST_FIXES: FixId[] = ["spaces", "punct", "capital", "overlap", "short", "gap"];

const loadFixes = (): FixId[] => {
  try {
    const v = JSON.parse(localStorage.getItem(FIXES_KEY) ?? "null");
    const known = JSON.parse(localStorage.getItem(FIXES_KNOWN_KEY) ?? "null");
    const seen: FixId[] = Array.isArray(known) ? known : FIRST_FIXES;
    if (Array.isArray(v)) return FIXES.map((f) => f.id).filter((id) => v.includes(id) || !seen.includes(id));
  } catch {
    // Not remembered.
  }
  return FIXES.map((f) => f.id);
};

const loadProfile = (): CheckProfileId => {
  try {
    const v = localStorage.getItem(PROFILE_KEY);
    if (CHECK_PROFILES.some((p) => p.id === v)) return v as CheckProfileId;
  } catch {
    // Not remembered.
  }
  return "standard";
};

/**
 * The subtitles SRT and VTT export would write, checked against reading speed and timing rules.
 * Problem cues are listed; a click seeks to one. `cues` is null until there is a transcript.
 */
export function CheckSection({
  cues,
  speakers,
  onSeek,
  onFix,
  previewFix,
}: {
  cues: Cue[] | null;
  speakers?: string[];
  onSeek: (t: number) => void;
  onFix?: (ids: FixId[], profileId: CheckProfileId) => void;
  /** Total changes the chosen fixes would make. */
  previewFix?: (ids: FixId[], profileId: CheckProfileId) => number;
}) {
  const [profileId, setProfileId] = useState<CheckProfileId>(loadProfile);
  const profile = CHECK_PROFILES.find((p) => p.id === profileId) ?? CHECK_PROFILES[0];
  const issues = useMemo(() => (cues ? checkCues(cues, profile, speakers) : []), [cues, profile, speakers]);

  const [fixIds, setFixIds] = useState<FixId[]>(loadFixes);
  const [done, setDone] = useState<number | null>(null);
  // The note holds until the cues change again; the first change is the fix itself.
  const skip = useRef(false);
  useEffect(() => {
    if (skip.current) skip.current = false;
    else setDone(null);
  }, [cues]);
  const pending = useMemo(
    () => (previewFix && cues ? previewFix(fixIds, profileId) : 0),
    [previewFix, cues, fixIds, profileId],
  );
  const toggleFix = (id: FixId, on: boolean) => {
    const next = FIXES.map((f) => f.id).filter((x) => (x === id ? on : fixIds.includes(x)));
    setFixIds(next);
    try {
      localStorage.setItem(FIXES_KEY, JSON.stringify(next));
      localStorage.setItem(FIXES_KNOWN_KEY, JSON.stringify(FIXES.map((f) => f.id)));
    } catch {
      // The choice still holds for now.
    }
  };
  const runFix = () => {
    if (!onFix) return;
    skip.current = true;
    onFix(fixIds, profileId);
    setDone(pending);
  };

  const pick = (id: CheckProfileId) => {
    setProfileId(id);
    try {
      localStorage.setItem(PROFILE_KEY, id);
    } catch {
      // The choice still holds for now.
    }
  };

  return (
    <Section title="Altyazı denetimi">
      <Row>
        <RowLabel>Kurallar</RowLabel>
        <Select<CheckProfileId>
          label="Denetim kuralları"
          value={profileId}
          options={OPTIONS}
          onChange={pick}
          render={(o) => (
            <span className={OPT}>
              <span className={OPT_TEXT}>
                <span className={OPT_TITLE}>{o.label}</span>
              </span>
            </span>
          )}
        />
      </Row>
      {!cues || !cues.length ? (
        <Hint>Yazıya dökülünce altyazılar burada okuma hızına ve zamanlamaya göre denetlenir.</Hint>
      ) : !issues.length ? (
        <p className="m-0 text-[12.5px] text-fg-2">Bütün altyazılar kurallara uyuyor.</p>
      ) : (
        <>
          <p className="m-0 text-[12.5px] text-fg-2">
            {cues.length} altyazının {issues.length} tanesinde sorun var
          </p>
          <div className="flex max-h-72 flex-col overflow-y-auto rounded-ui-sm border border-line bg-bg-1">
            {issues.slice(0, MAX_ROWS).map((issue) => (
              <button
                key={issue.index}
                type="button"
                onClick={() => onSeek(issue.cue.start)}
                className="flex min-w-0 cursor-pointer flex-col gap-0.5 border-0 border-b border-line bg-transparent px-2 py-1.5 text-left last:border-b-0 hover:bg-line"
              >
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="flex-none text-[11.5px] text-fg-3 tabular-nums [font-feature-settings:'tnum'_1]">
                    {clock(issue.cue.start)}
                  </span>
                  <span className="min-w-0 truncate text-[12.5px] text-fg">{cueText(issue.cue)}</span>
                </span>
                <span className="flex flex-wrap gap-x-2 text-[11.5px]">
                  {issue.kinds.map((k) => (
                    <span key={k} className={LOUD.includes(k) ? "text-mercan" : "text-fg-3"}>
                      {issueLabel(issue, k)}
                    </span>
                  ))}
                </span>
              </button>
            ))}
          </div>
          {issues.length > MAX_ROWS && <Hint>ve {issues.length - MAX_ROWS} tane daha</Hint>}
        </>
      )}
      {onFix && previewFix && cues && cues.length > 0 && (
        <div className="flex flex-col gap-1.5 border-t border-line pt-2">
          <span className="text-[12.5px] font-medium text-fg">Sık hataları düzelt</span>
          {FIXES.map((f) => (
            <label key={f.id} className="flex items-center gap-1.5 text-[12.5px] text-fg-2">
              <input type="checkbox" checked={fixIds.includes(f.id)} onChange={(e) => toggleFix(f.id, e.target.checked)} />
              {f.name}
            </label>
          ))}
          <div className="flex items-center gap-2">
            <Button type="button" disabled={pending === 0} onClick={runFix}>
              Düzelt ({pending})
            </Button>
          </div>
          {done !== null && (
            <Hint>{done} değişiklik yapıldı; ⌘Z / Ctrl+Z ile geri alınır.</Hint>
          )}
        </div>
      )}
      <Hint>
        Saniyedeki karakter (kr/sn), süre, satır uzunluğu ve altyazılar arası boşluk, SRT ve VTT dışa aktarmadaki
        altyazılara göre denetlenir. Satıra tıklayınca oraya gidilir.
      </Hint>
    </Section>
  );
}
