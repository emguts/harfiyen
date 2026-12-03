import type { ShotsState } from "../lib/useShots";
import { Button, Hint, Section } from "./ui";

/** Whole-transcript moves, seconds; [ and ] (with Shift: the bigger one) are read in App. */
export const SHIFT = 0.1;
export const SHIFT_BIG = 0.5;
const STEPS = [-SHIFT_BIG, -SHIFT, SHIFT, SHIFT_BIG];

/**
 * Every caption earlier or later at once; null when there is nothing to move.
 * Adapted from emguts/harfiyen.
 */
export function TimingSection({
  onShiftAll,
  fps,
  offFrame = 0,
  onSnapFrames,
  shots,
  onFindShots,
  onCancelShots,
  shotMoves = 0,
  onSnapShots,
  autoShots,
  onAutoShots,
}: {
  onShiftAll: ((seconds: number) => void) | null;
  /** The video's frame rate; unset (no video) hides the snap row. */
  fps?: number | null;
  /** How many times are off the frame grid. */
  offFrame?: number;
  /** Rounds every time to the frame grid. */
  onSnapFrames?: () => void;
  /** Looking for the video's shot changes; unset (no video) hides the row. */
  shots?: ShotsState;
  onFindShots?: () => void;
  onCancelShots?: () => void;
  /** How many subtitle starts and ends onSnapShots would move onto a cut. */
  shotMoves?: number;
  onSnapShots?: () => void;
  /** Shot changes are looked for as soon as a video opens. */
  autoShots?: boolean;
  onAutoShots?: (on: boolean) => void;
}) {
  const note = "text-[11.5px] text-fg-3";
  return (
    <Section title="Zamanlama">
      <div className="flex flex-wrap gap-1.5">
        {STEPS.map((d) => (
          <Button
            key={d}
            disabled={!onShiftAll}
            onClick={() => onShiftAll?.(d)}
            title={`${Math.abs(d) === SHIFT ? "" : "Shift + "}${d < 0 ? "[" : "]"}`}
          >
            {d > 0 ? "+" : "−"}
            {String(Math.abs(d)).replace(".", ",")} sn
          </Button>
        ))}
      </div>
      {fps ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={!offFrame || !onSnapFrames} onClick={() => onSnapFrames?.()}>
            Kareye oturt
          </Button>
          <span className={note}>
            {String(Math.round(fps * 1000) / 1000).replace(".", ",")} fps · {offFrame ? `${offFrame} zaman kare dışında` : "Bütün zamanlar karede"}
          </span>
        </div>
      ) : null}
      {shots && (
        <div className="flex flex-wrap items-center gap-2">
          {shots.status === "running" ? (
            <Button onClick={() => onCancelShots?.()}>Durdur</Button>
          ) : shots.status === "done" ? (
            <Button disabled={!shotMoves || !onSnapShots} onClick={() => onSnapShots?.()}>
              Kesmelere oturt
            </Button>
          ) : (
            <Button disabled={!onFindShots} onClick={() => onFindShots?.()}>
              Sahne kesmelerini bul
            </Button>
          )}
          <span className={note}>
            {shots.status === "running"
              ? `Kareler okunuyor · %${Math.round(shots.progress * 100)} · ${shots.cuts.length} kesme`
              : shots.status === "done"
                ? `${shots.cuts.length} kesme · ${shotMoves ? `${shotMoves} zaman kesmeye yakın` : "Oturtulacak zaman yok"}`
                : shots.status === "error"
                  ? "Bu videonun kareleri burada okunamadı"
                  : "Altyazıyı görüntünün değiştiği anlara oturtmak için"}
          </span>
          {onAutoShots && (
            <label className="flex basis-full items-center gap-1.5 text-[12px] text-fg-2">
              <input type="checkbox" checked={!!autoShots} onChange={(e) => onAutoShots(e.target.checked)} />
              Video açılınca kendiliğinden bul
            </label>
          )}
        </div>
      )}
      <Hint>
        Bütün altyazıyı, çevirisiyle birlikte öne ya da geriye alır; <b>[</b> ve <b>]</b>, Shift ile 0,5 sn. Tek bir
        satırın ya da kelimenin zamanı için transkriptte satırın üstüne gelip saat simgesine tıkla. Kareye oturt, başlangıç ve
        bitişleri videonun karelerine yuvarlar; kesmelere oturt, sahne değişimine 0,3 sn'den yakın olanları tam o ana
        taşır. Her değişiklik ⌘Z / Ctrl+Z ile geri alınır.
      </Hint>
    </Section>
  );
}
