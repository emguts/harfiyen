import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { Beeper, inBleep } from "./bleep";
import { readStorage, writeStorage } from "./storage";

export interface Player {
  /** Attach to the (invisible) <video>/<audio> that does decoding and sound. */
  ref: (el: HTMLMediaElement | null) => void;
  el: HTMLMediaElement | null;
  url: string | null;
  isVideo: boolean;
  /** Updated only on discrete events (seek, play, pause, ended, loadedmetadata, src reset). */
  time: number;
  /** Subscribe to live playback time ticks without causing React state updates in the host component. */
  subscribeTime: (cb: () => void) => () => void;
  /** Read the current live playback time in seconds. */
  getTime: () => number;
  duration: number;
  playing: boolean;
  muted: boolean;
  toggle: () => void;
  seek: (t: number) => void;
  /** Seek for the app itself (e.g. following a transcription): not counted in `touches`. */
  preview: (t: number) => void;
  /** How often the user played, paused or sought; changes mean they took over. */
  touches: RefObject<number>;
  setMuted: (m: boolean) => void;
  /** The listener's level, 0 to 1. useDubPlayback applies it to the element. */
  volume: number;
  setVolume: (v: number) => void;
}

export type PlayerTimeSource = {
  subscribeTime?: (cb: () => void) => () => void;
  getTime?: () => number;
  time?: number;
};

const noopSubscribe = () => () => {};

/**
 * Subscribe to a player's live playback time, optionally quantized to `quantumSec`
 * (e.g. `1` for 1 Hz clocks) so the component only re-renders when the bucket changes.
 */
export function usePlayerTime(source: PlayerTimeSource, quantumSec = 0): number {
  const subscribe = source.subscribeTime ?? noopSubscribe;
  const getSnapshot = () => {
    const t = source.getTime ? source.getTime() : (source.time ?? 0);
    return quantumSec > 0 ? Math.floor(t / quantumSec) * quantumSec : t;
  };
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Subscribe to a derived value computed from a player's live playback time.
 * Only re-renders when `Object.is` reports a different selected value.
 */
export function usePlayerSelector<T>(source: PlayerTimeSource, selector: (t: number) => T): T {
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const subscribe = source.subscribeTime ?? noopSubscribe;
  const getSnapshot = () => {
    const t = source.getTime ? source.getTime() : (source.time ?? 0);
    return selectorRef.current(t);
  };
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const VOLUME_KEY = "harfiyen.volume";

function savedVolume() {
  const raw = readStorage(VOLUME_KEY);
  if (raw === null) return 1;
  const v = Number(raw);
  return v >= 0 && v <= 1 ? v : 1;
}

/** Might have a picture. Containers like WebM/MP4 can also be audio-only;
 *  usePlayer settles that once the metadata has loaded. */
export const isVideoFile = (f: File) =>
  f.type ? f.type.startsWith("video/") : /\.(mp4|mov|mkv|webm|m4v)$/i.test(f.name);

/**
 * Media element state for the custom WebGPU player. With a `range` (the
 * trim), playback stops at its end, and playing from outside it starts at
 * its beginning; seeking anywhere still works, to look around. Playback
 * jumps over the `cuts` (jump cut), as the exported video does. Over the
 * `bleeps` (censored words) the file's sound is turned out and a tone plays.
 */
export function usePlayer(
  file: File | null,
  range: { start: number; end: number } | null = null,
  cuts: { start: number; end: number }[] = [],
  bleeps: { start: number; end: number }[] = [],
): Player {
  const [el, setEl] = useState<HTMLMediaElement | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMutedState] = useState(false);
  const [volume, setVolumeState] = useState(savedVolume);
  /** null until metadata says whether the file has a picture. */
  const [hasPicture, setHasPicture] = useState<boolean | null>(null);
  /** Live playback time, read by subscribers via `getTime`/`subscribeTime`. */
  const timeRef = useRef(0);
  const listenersRef = useRef(new Set<() => void>());
  /** Where a scrub wants to be once the running seek lands. */
  const pending = useRef<number | null>(null);
  /** The scrub's latest time, shown at the next frame (see preview). */
  const scrubTo = useRef(0);
  const scrubFrame = useRef(0);
  const touches = useRef(0);
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const rangeRef = useRef(range);
  rangeRef.current = range;
  const cutsRef = useRef(cuts);
  cutsRef.current = cuts;
  const bleepsRef = useRef(bleeps);
  bleepsRef.current = bleeps;

  const notifyTime = useCallback((t: number) => {
    if (timeRef.current === t) return;
    timeRef.current = t;
    for (const cb of listenersRef.current) cb();
  }, []);

  const syncDiscreteTime = useCallback(
    (t: number) => {
      notifyTime(t);
      setTime(t);
    },
    [notifyTime],
  );

  const subscribeTime = useCallback((cb: () => void) => {
    listenersRef.current.add(cb);
    return () => {
      listenersRef.current.delete(cb);
    };
  }, []);

  const getTime = useCallback(() => timeRef.current, []);

  // Object URL tied to the effect, so StrictMode's re-run cannot revoke one in use.
  useEffect(() => {
    syncDiscreteTime(0);
    setDuration(0);
    setPlaying(false);
    setHasPicture(null);
    if (!file) {
      setUrl(null);
      return;
    }
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file, syncDiscreteTime]);

  useEffect(() => {
    pending.current = null;
    if (!el) return;
    const on = (type: string, fn: () => void) => {
      el.addEventListener(type, fn);
      return () => el.removeEventListener(type, fn);
    };

    let raf = 0;
    let lastNotified = -1;
    // Over a bleep the element is turned to 0 and the tone sounds; `heard` is the level to give back.
    const beeper = new Beeper();
    let bleeping = false;
    let heard = 1;
    let bleepBaseVolume = 1;

    const setBleeping = (onBleep: boolean) => {
      if (onBleep === bleeping) return;
      bleeping = onBleep;
      if (onBleep) {
        heard = el.volume;
        bleepBaseVolume = volumeRef.current;
        el.volume = 0;
        beeper.set(el.muted ? 0 : heard);
      } else {
        const curVol = volumeRef.current;
        const restored =
          curVol === bleepBaseVolume
            ? heard
            : bleepBaseVolume > 0
              ? Math.max(0, Math.min(1, heard * (curVol / bleepBaseVolume)))
              : curVol;
        el.volume = restored;
        beeper.set(0);
      }
    };

    const stopLoop = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };

    const tick = () => {
      raf = 0;
      if (el.paused || el.ended) {
        setBleeping(false);
        return;
      }
      // A little ahead of the clock, which runs behind what the frame has just played.
      const b = bleepsRef.current;
      setBleeping(b.length > 0 && !el.seeking && inBleep(b, el.currentTime + 0.02));
      const r = rangeRef.current;
      if (r && el.currentTime >= r.end) {
        el.pause();
        el.currentTime = r.end;
        setBleeping(false);
        lastNotified = r.end;
        syncDiscreteTime(r.end);
        return;
      }
      // In a cut: on to its end (not while that seek is still running).
      if (!el.seeking && cutsRef.current.length) {
        const t = el.currentTime;
        const cut = cutsRef.current.find((c) => t >= c.start - 0.01 && t < c.end - 0.02);
        if (cut) {
          const stopAt = r ? r.end : Number.isFinite(el.duration) && el.duration > 0 ? el.duration : Infinity;
          if (cut.end >= stopAt - 0.02) {
            const end = Math.min(cut.end, stopAt);
            el.pause();
            el.currentTime = end;
            setBleeping(false);
            lastNotified = end;
            syncDiscreteTime(end);
            return;
          }
          el.currentTime = cut.end;
        }
      }
      if (!el.paused && Math.abs(el.currentTime - lastNotified) >= 0.033) {
        lastNotified = el.currentTime;
        notifyTime(lastNotified);
      }
      if (!el.paused && !el.ended) raf = requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (!raf && !el.paused && !el.ended) raf = requestAnimationFrame(tick);
    };

    const offs = [
      // Notify live subscribers on timeupdate too (e.g. background tabs where rAF is throttled) without calling setTime.
      on("timeupdate", () => {
        if (el.currentTime !== lastNotified) {
          lastNotified = el.currentTime;
          notifyTime(lastNotified);
        }
      }),
      on("seeked", () => {
        // A scrub moved on while this seek ran: go there now.
        const t = pending.current;
        pending.current = null;
        if (t !== null && t !== el.currentTime) {
          el.currentTime = t;
        } else {
          lastNotified = el.currentTime;
          syncDiscreteTime(el.currentTime);
        }
      }),
      on("durationchange", () => setDuration(Number.isFinite(el.duration) ? el.duration : 0)),
      on("play", () => {
        setPlaying(true);
        lastNotified = el.currentTime;
        syncDiscreteTime(el.currentTime);
        startLoop();
      }),
      on("pause", () => {
        stopLoop();
        setBleeping(false);
        setPlaying(false);
        lastNotified = el.currentTime;
        syncDiscreteTime(el.currentTime);
      }),
      on("ended", () => {
        stopLoop();
        setBleeping(false);
        setPlaying(false);
        lastNotified = el.currentTime;
        syncDiscreteTime(el.currentTime);
      }),
      on("volumechange", () => {
        setMutedState(el.muted);
        if (bleeping) {
          // If external volume control (e.g. useDubPlayback) updated el.volume during a bleep,
          // capture the new target level and keep the media silent until the bleep ends.
          if (el.volume > 0) {
            heard = el.volume;
            bleepBaseVolume = volumeRef.current;
            el.volume = 0;
          }
          beeper.set(el.muted ? 0 : heard);
        }
      }),
      on("loadedmetadata", () => {
        setHasPicture(el instanceof HTMLVideoElement && el.videoWidth > 0);
        lastNotified = el.currentTime;
        syncDiscreteTime(el.currentTime);
      }),
    ];

    if (!el.paused && !el.ended) startLoop();

    return () => {
      offs.forEach((f) => f());
      stopLoop();
      setBleeping(false);
      beeper.close();
      cancelAnimationFrame(scrubFrame.current);
      scrubFrame.current = 0;
    };
  }, [el, notifyTime, syncDiscreteTime]);

  const toggle = useCallback(() => {
    if (!el) return;
    touches.current++;
    if (!el.paused) return el.pause();
    const r = rangeRef.current;
    // Within a few frames of the end counts as the end, else play would stop at once.
    if (r && (el.currentTime < r.start || el.currentTime >= r.end - 0.05)) el.currentTime = r.start;
    void el.play();
  }, [el]);

  // Scrubbing sets a new time on every pointer move. Each one cancels the seek
  // before it, so no frame is ever decoded; while one runs, keep only the latest.
  const preview = useCallback(
    (t: number) => {
      if (!el) return;
      const to = Math.max(0, t);
      if (el.seeking) pending.current = to;
      else el.currentTime = to;
      scrubTo.current = to;
      notifyTime(to);
      scrubFrame.current ||= requestAnimationFrame(() => {
        scrubFrame.current = 0;
        setTime(scrubTo.current);
      });
    },
    [el, notifyTime],
  );

  const seek = useCallback(
    (t: number) => {
      touches.current++;
      preview(t);
    },
    [preview],
  );

  const setMuted = useCallback((m: boolean) => el && (el.muted = m), [el]);

  const setVolume = useCallback(
    (v: number) => {
      const to = Math.max(0, Math.min(1, v));
      volumeRef.current = to;
      setVolumeState(to);
      // Moving the level up means the listener wants to hear it.
      if (el && to > 0) el.muted = false;
      writeStorage(VOLUME_KEY, String(to));
    },
    [el],
  );

  return {
    ref: setEl,
    el,
    url,
    // A video container without a video track is treated as audio (aura).
    isVideo: !!file && isVideoFile(file) && hasPicture !== false,
    time,
    subscribeTime,
    getTime,
    duration,
    playing,
    muted,
    toggle,
    seek,
    preview,
    touches,
    setMuted,
    volume,
    setVolume,
  };
}
