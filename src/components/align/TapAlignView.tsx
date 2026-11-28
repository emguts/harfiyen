import { useEffect, useRef, useState } from "react";
import type { TapPlayback } from "../AlignBar";
import { IconClose } from "../icons";
import { Button, IconButton } from "../ui";

const SMALL = "h-[26px] flex-none px-2";
const OFFSET_KEY = "harfiyen.tapOffset";
/** Reaction time taken off each tap, ms: its default, limit and step. */
const OFFSET_DEFAULT = 150;
const OFFSET_MAX = 600;
const OFFSET_STEP = 25;
/** Arrow-key jump while timing by hand, seconds. */
const JUMP = 5;
/** Going back to a line plays this much before it, seconds. */
const PREROLL = 2;

/** m:ss */
const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

const loadOffset = () => {
  try {
    const v = localStorage.getItem(OFFSET_KEY);
    return v !== null && Number.isFinite(+v) && +v >= 0 && +v <= OFFSET_MAX ? +v : OFFSET_DEFAULT;
  } catch {
    return OFFSET_DEFAULT;
  }
};

const saveOffset = (value: number) => {
  try {
    localStorage.setItem(OFFSET_KEY, String(value));
  } catch {
    // Not remembered; the choice still holds for now.
  }
};

/**
 * Tap-to-time view for AlignBar. Plays the audio while the user marks where each
 * line or sentence starts. Uses a single ref-backed capture keydown listener (`[]`
 * deps) and focuses the container once on mount without stealing focus on updates.
 */
export function TapAlignView({
  units,
  lines,
  lang,
  playback,
  onFinish,
}: {
  units: string[][];
  lines: boolean;
  lang: string;
  playback: TapPlayback;
  onFinish: (done: number[] | null) => void;
}) {
  const [taps, setTaps] = useState<number[]>([]);
  const [offset, setOffset] = useState(loadOffset);
  const [now, setNow] = useState(() => playback.time());
  const tapBox = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const unitName = lines ? "Satır" : "Cümle";

  const nudgeOffset = (d: number) =>
    setOffset((o) => {
      const v = Math.min(OFFSET_MAX, Math.max(0, o + d));
      saveOffset(v);
      return v;
    });

  const finish = (done: number[] | null) => {
    playback.stop();
    onFinish(done);
  };

  const tap = () => {
    const t = Math.max(taps[taps.length - 1] ?? 0, playback.time() - offset / 1000);
    const next = [...taps, t];
    if (next.length >= units.length) finish(next);
    else setTaps(next);
  };

  /** Times unit `n` again: forgets its mark and the ones after, and plays from just before it. */
  const redoFrom = (n: number) => {
    if (n >= taps.length) return;
    playback.seek(Math.max(taps[n - 1] ?? 0, taps[n] - PREROLL, 0));
    setTaps(taps.slice(0, n));
  };

  const undoTap = () => {
    if (taps.length) redoFrom(taps.length - 1);
  };

  const restart = () => {
    setTaps([]);
    playback.start();
  };

  /** Jumps back or ahead; going back forgets the marks after the new time. */
  const jump = (d: number) => {
    const t = Math.max(0, playback.time() + d);
    playback.seek(t);
    if (d < 0) setTaps(taps.filter((x) => x < t));
  };

  // Focus once on mount so keyboard capture begins cleanly without stealing focus on re-renders.
  useEffect(() => {
    tapBox.current?.focus();
  }, []);

  // Poll playhead at 10 Hz while timing by hand.
  const timeRef = useRef(playback.time);
  timeRef.current = playback.time;
  useEffect(() => {
    const id = window.setInterval(() => setNow(timeRef.current()), 100);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    listRef.current?.querySelector("[data-current]")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [taps.length]);

  // Capture-phase shortcuts with `[]` deps backed by a ref so listeners never churn.
  const handlersRef = useRef({ tap, playback, undoTap, finish, taps, jump, nudgeOffset });
  handlersRef.current = { tap, playback, undoTap, finish, taps, jump, nudgeOffset };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const h = handlersRef.current;
      if (e.key === "Enter") h.tap();
      else if (e.key === " ") h.playback.toggle();
      else if (e.key === "Backspace") h.undoTap();
      else if (e.key === "Escape") h.finish(h.taps);
      else if (e.key === "ArrowLeft") h.jump(-JUMP);
      else if (e.key === "ArrowRight") h.jump(JUMP);
      else if (e.key === "+" || e.key === "=") h.nudgeOffset(OFFSET_STEP);
      else if (e.key === "-" || e.key === "_") h.nudgeOffset(-OFFSET_STEP);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const n = taps.length;

  return (
    <div
      ref={tapBox}
      tabIndex={-1}
      className="grid flex-none gap-1.5 border-b border-line-soft px-3.5 py-2 text-[12px] text-fg-2 outline-none"
    >
      <div className="flex items-center gap-1.5">
        <span className="flex-1 font-medium text-fg">
          Elle tempo · {unitName} {n + 1} / {units.length}
        </span>
        <IconButton onClick={() => finish(null)} title="Kapat" aria-label="Metni hizalamayı kapat">
          <IconClose size={14} />
        </IconButton>
      </div>
      <div className="flex items-center gap-1.5">
        <span className="flex-1 tabular-nums text-fg-3">{clock(now)}</span>
        <Button className={SMALL} onClick={() => playback.toggle()} title="Boşluk">
          {playback.playing ? "Duraklat" : "Çal"}
        </Button>
        <Button className={SMALL} onClick={restart} title="İşaretleri silip baştan başla">
          Baştan
        </Button>
      </div>
      <ol
        ref={listRef}
        className="m-0 max-h-[200px] list-none overflow-y-auto rounded-ui-sm border border-line p-1"
        lang={lang}
      >
        {units.map((u, i) => (
          <li key={i} data-current={i === n || undefined}>
            <button
              type="button"
              disabled={i > n}
              onClick={() => redoFrom(i)}
              title={i < n ? `Bu ${lines ? "satırdan" : "cümleden"} yeniden işaretle` : undefined}
              className={`flex w-full gap-2 rounded-ui-sm border-0 border-l-2 bg-transparent px-1.5 py-1 text-left leading-[1.45] ${
                i === n
                  ? "border-cini text-[13px] font-medium text-fg"
                  : i < n
                    ? "cursor-pointer border-transparent text-fg-2 hover:bg-line"
                    : "border-transparent text-fg-3"
              }`}
            >
              <span className="w-9 shrink-0 text-[11px] text-fg-3 tabular-nums">{i < n ? clock(taps[i]) : ""}</span>
              <span>{u.join(" ")}</span>
            </button>
          </li>
        ))}
      </ol>
      <div className="flex items-center gap-1.5">
        <span className="flex-1 tabular-nums">Tepki payı: {offset} ms</span>
        <Button className={SMALL} onClick={() => nudgeOffset(-OFFSET_STEP)} title="Eksi (−)">
          −
        </Button>
        <Button className={SMALL} onClick={() => nudgeOffset(OFFSET_STEP)} title="Artı (+)">
          +
        </Button>
      </div>
      <p className="m-0 text-[11.5px] leading-normal text-fg-3">
        {unitName} başlarken <b>Enter</b> · <b>Backspace</b> son işareti siler ve kaydı onun {PREROLL} sn öncesine
        alır · <b>←</b> / <b>→</b> {JUMP} sn geri / ileri (geri gidince sonraki işaretler silinir) · <b>Boşluk</b>{" "}
        duraklatır · <b>+</b> / <b>−</b> tepki payı · <b>Esc</b> bitirir. Listede işaretli bir{" "}
        {lines ? "satıra" : "cümleye"} tıklarsan oradan yeniden işaretlersin. Tepki payı her basıştan düşülür: altyazı
        geç geliyorsa artır, erken geliyorsa azalt. İşaretlenmeyen {lines ? "satırlar" : "cümleler"} sonuncunun ardına
        dizilir.
      </p>
      <div className="flex items-center gap-1.5">
        <Button variant="primary" className={SMALL} onClick={tap}>
          {unitName} başladı
        </Button>
        <Button className={SMALL} disabled={!n} onClick={undoTap}>
          Geri
        </Button>
        <span className="flex-1" />
        <Button className={SMALL} onClick={() => finish(null)} title="İşaretleri at, metni değiştirme">
          Vazgeç
        </Button>
        <Button className={SMALL} disabled={!n} onClick={() => finish(taps)}>
          Bitir
        </Button>
      </div>
    </div>
  );
}
