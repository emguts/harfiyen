import type { Cue } from "../../lib/cues";
import { clock, duration as fmtDuration } from "../../lib/format";
import { usePlayerTime, type Player } from "../../lib/usePlayer";
import type { Job, TimeRange } from "../../lib/useTranscriber";
import type { LiveMeter } from "../../render/aura";
import { IconMuted, IconPause, IconPlay, IconScissors, IconSound } from "../icons";
import { RecordButton } from "../RecordButton";
import { Timeline, TIMELINE } from "../Timeline";
import { Button } from "../ui";
import { T } from "../../i18n";

/** Play and mute in the transport bar. */
const TP_BTN =
  "grid size-8 flex-none place-items-center rounded-ui border-0 bg-transparent text-fg transition-all duration-150 ease-[ease] hover:not-disabled:bg-raised hover:not-disabled:text-fg-strong disabled:opacity-35 max-[860px]:size-10";

/** Isolated 1 Hz clock subscriber so playback ticks never re-render App or TransportBar. */
function TransportClock({ player, fallbackDuration }: { player: Player; fallbackDuration: number }) {
  const time = usePlayerTime(player, 1);
  return (
    <span className="min-w-24 flex-none text-[12px] text-fg-3 tabular-nums font-features-['tnum'_1] max-[860px]:min-w-0 max-[860px]:flex-1 max-[860px]:text-[13px]">
      <strong className="font-semibold text-fg">{clock(time)}</strong> / {clock(player.duration || fallbackDuration)}
    </span>
  );
}

export function TransportBar({
  job,
  player,
  liveWaiting,
  micBlocked,
  onStartLive,
  onStopLive,
  wave,
  subtitleLines,
  liveMeter,
  trim,
  trimming,
  trimDraft,
  draftWhole,
  trimLocked,
  fileDuration,
  cuts,
  shotCuts,
  onCueTime,
  onTrimDraft,
  onStartTrimming,
  onCancelTrimming,
  onFinishTrimming,
}: {
  job: Job | null;
  player: Player;
  liveWaiting: boolean;
  micBlocked: string | null;
  onStartLive: () => void;
  onStopLive: () => void;
  wave: Float32Array | null;
  subtitleLines: Cue[];
  liveMeter: LiveMeter | null;
  trim: TimeRange | null;
  trimming: boolean;
  trimDraft: TimeRange | null;
  draftWhole: boolean;
  trimLocked: boolean;
  fileDuration: number;
  cuts: TimeRange[];
  shotCuts: number[];
  onCueTime?: (from: { start: number; end: number }, to: { start: number; end: number }) => void;
  onTrimDraft: (r: TimeRange | null) => void;
  onStartTrimming: () => void;
  onCancelTrimming: () => void;
  onFinishTrimming: () => void;
}) {
  return (
    <div className="flex items-center gap-2 border-t border-line-soft bg-pane px-3.5 max-[860px]:order-2 max-[860px]:flex-wrap max-[860px]:gap-y-1 max-[860px]:px-2.5 max-[860px]:pt-2.5 max-[860px]:pb-1.5">
      <RecordButton
        recording={!!job?.recording}
        waiting={liveWaiting}
        onStart={onStartLive}
        disabledReason={micBlocked}
        onStop={onStopLive}
      />
      <span className="mx-1 h-5.5 w-px flex-none bg-line" aria-hidden />
      <button
        className={TP_BTN}
        onClick={player.toggle}
        disabled={!job || job.recording}
        aria-label={player.playing ? "Duraklat" : "Oynat"}
      >
        {player.playing ? <IconPause /> : <IconPlay />}
      </button>
      <TransportClock player={player} fallbackDuration={job?.duration || 0} />
      <div className="group/vol relative flex flex-none items-center">
        <button
          className={TP_BTN}
          onClick={() => {
            if (player.muted || player.volume === 0) {
              player.setMuted(false);
              if (player.volume === 0) player.setVolume(1);
            } else player.setMuted(true);
          }}
          disabled={!job || job.recording}
          aria-label={player.muted || player.volume === 0 ? T.player.unmute : T.player.mute}
        >
          {player.muted || player.volume === 0 ? <IconMuted /> : <IconSound />}
        </button>
        {job && !job.recording && (
          <div className="pointer-events-none invisible absolute bottom-full left-1/2 z-20 -translate-x-1/2 translate-y-1 pb-1.5 opacity-0 transition-all duration-150 ease-out group-focus-within/vol:pointer-events-auto group-focus-within/vol:visible group-focus-within/vol:translate-y-0 group-focus-within/vol:opacity-100 group-hover/vol:pointer-events-auto group-hover/vol:visible group-hover/vol:translate-y-0 group-hover/vol:opacity-100">
            <div className="flex h-28 w-8 items-center justify-center rounded-[10px] border border-popover-line bg-popover shadow-[0_12px_28px_var(--shadow-pop),0_0_0_1px_var(--tint)] backdrop-blur-lg">
              <input
                type="range"
                className="slider m-0 h-4.5 w-20 flex-none -rotate-90"
                min={0}
                max={1}
                step={0.01}
                value={player.muted ? 0 : player.volume}
                aria-label={T.player.volume}
                title={`Ses: %${Math.round((player.muted ? 0 : player.volume) * 100)}`}
                onChange={(e) => player.setVolume(Number(e.target.value))}
              />
            </div>
          </div>
        )}
      </div>
      {job ? (
        <Timeline
          peaks={wave ?? job.peaks}
          duration={player.duration || job.duration || 0}
          decoded={job.status === "idle" ? 0 : job.decoded}
          doneFrom={job.range?.start ?? 0}
          time={player.time}
          subscribeTime={player.subscribeTime}
          getTime={player.getTime}
          media={player.el}
          cues={subtitleLines}
          live={job.recording ? liveMeter : null}
          onSeek={player.seek}
          range={trimming ? trimDraft : trim}
          onRange={trimming ? onTrimDraft : undefined}
          cuts={cuts}
          onCueTime={onCueTime}
          shots={shotCuts}
        />
      ) : (
        <div className={TIMELINE} />
      )}
      {job && !job.live && trimming ? (
        <div className="ml-2 flex flex-none items-center gap-1.5 max-[860px]:ml-auto">
          <span className="grid text-right text-[12px] text-fg-3 tabular-nums max-[1100px]:hidden">
            <span className="invisible col-start-1 row-start-1" aria-hidden>
              {`${clock(0)} – ${clock(fileDuration)}, ${fmtDuration(fileDuration)}`}
            </span>
            <span className="col-start-1 row-start-1">
              {trimDraft && !draftWhole
                ? `${clock(trimDraft.start)} – ${clock(trimDraft.end)}, ${fmtDuration(trimDraft.end - trimDraft.start)}`
                : T.player.whole}
            </span>
          </span>
          <Button onClick={() => onTrimDraft(null)} disabled={draftWhole}>
            {T.player.reset}
          </Button>
          <Button onClick={onCancelTrimming}>{T.common.cancel}</Button>
          <Button variant="primary" onClick={onFinishTrimming}>
            {T.player.done}
          </Button>
        </div>
      ) : (
        job &&
        !job.live && (
          <button
            className={`${TP_BTN} relative ml-1`}
            onClick={onStartTrimming}
            disabled={trimLocked}
            aria-label={T.player.trim}
            title={
              trim
                ? T.player.trimmed(clock(trim.start), clock(trim.end))
                : T.player.trimTip
            }
          >
            <IconScissors />
            {trim && <span className="absolute top-1 right-1 size-1.5 rounded-full bg-firuze" aria-hidden />}
          </button>
        )
      )}
    </div>
  );
}
