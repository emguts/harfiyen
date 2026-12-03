import { useEffect, useRef } from "react";
import { SHIFT, SHIFT_BIG } from "../components/TimingSection";
import type { Player } from "./usePlayer";
import type { Job } from "./useTranscriber";

/**
 * Single ref-backed global `keydown` handler (`[]` deps — never re-attaches on playback or state ticks).
 * Handles R (mic), Enter/Escape (trimming), I/O (trim at playhead), [/] (shift all), ⌘F (find), ⌘Z (undo).
 */
export function useAppShortcuts(handlers: {
  job: Job | null;
  liveWaiting: boolean;
  trimming: boolean;
  editable: boolean;
  player: Player;
  stopLive: () => Promise<void>;
  goLive: () => Promise<void>;
  finishTrimming: () => void;
  cancelTrimming: () => void;
  trimAt: (end: "start" | "end", t: number) => void;
  onShiftAll: (seconds: number) => void;
  showFind: () => void;
  undo: () => void;
}) {
  const ref = useRef(handlers);
  ref.current = handlers;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const h = ref.current;
      const target = e.target as HTMLElement | null;
      // Not behind an open window (settings).
      if (target?.closest("dialog")) return;
      const inField = !!target?.closest("input, textarea, select, [contenteditable]");

      if (!inField && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === "r") {
        e.preventDefault();
        if (h.job?.recording || h.liveWaiting) void h.stopLive();
        else void h.goLive();
        return;
      }

      // Picking the trim: Enter keeps it, Escape drops it.
      if (h.trimming && !inField && (e.key === "Enter" || e.key === "Escape")) {
        if (e.key === "Enter" && target?.closest("button")) return;
        e.preventDefault();
        if (e.key === "Enter") h.finishTrimming();
        else h.cancelTrimming();
        return;
      }

      // I and O: the trim starts or ends at the playhead.
      const key = e.key.toLowerCase();
      if (!inField && !e.metaKey && !e.ctrlKey && !e.altKey && (key === "i" || key === "o")) {
        if (!h.job?.file || h.job.live || h.job.status === "running" || !h.player.el) return;
        e.preventDefault();
        h.trimAt(key === "i" ? "start" : "end", h.player.el.currentTime);
        return;
      }

      // [ and ]: every caption earlier or later (with Shift: the bigger step).
      if (
        !inField &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        (e.code === "BracketLeft" || e.code === "BracketRight")
      ) {
        if (!h.editable) return;
        e.preventDefault();
        const step = e.shiftKey ? SHIFT_BIG : SHIFT;
        h.onShiftAll(e.code === "BracketLeft" ? -step : step);
        return;
      }

      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && key === "f" && h.editable) {
        e.preventDefault();
        h.showFind();
        return;
      }

      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && key === "z") {
        if (target?.closest("input, textarea, [contenteditable]")) return;
        e.preventDefault();
        h.undo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
