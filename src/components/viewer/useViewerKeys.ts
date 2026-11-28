import { useEffect, useRef } from "react";
import { dragCrop, type Crop } from "../../lib/crop";
import type { Player } from "../../lib/usePlayer";

export interface ViewerKeysState {
  active: boolean;
  url: string | null;
  player: Player;
  getTime?: () => number;
  draft: Crop | null;
  placing: boolean;
  picture: { w: number; h: number };
  canCrop: boolean;
  pickingAspect: boolean;
  setDraft: (c: Crop | null) => void;
  finishCrop: () => void;
  startCrop: () => void;
  closeAspect: () => void;
  toggleFullscreen: () => void;
}

/**
 * Ref-backed keyboard shortcut listener for the Viewer (`[]` deps, attached once).
 * Handles live-mode F/C/Escape as well as media-mode play/pause, accurate
 * `el.currentTime` arrow seeks, and crop nudge controls.
 */
export function useViewerKeys(state: ViewerKeysState) {
  const ref = useRef(state);
  ref.current = state;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = ref.current;
      const t = e.target as HTMLElement;
      if (!s.active || t.closest("input, textarea, select, [contenteditable], dialog") || e.metaKey || e.ctrlKey) {
        return;
      }
      if (s.draft && s.url) {
        // Cropping: Enter keeps it, Escape drops it, arrows move the slice a pixel (ten with Shift).
        const step = e.shiftKey ? 10 : 1;
        const nudge = {
          ArrowLeft: [-step, 0],
          ArrowRight: [step, 0],
          ArrowUp: [0, -step],
          ArrowDown: [0, step],
        }[e.key];
        if (e.key === "Escape") s.setDraft(null);
        else if (e.key === "Enter" && !t.closest("button")) s.finishCrop();
        else if (nudge && s.placing) {
          s.setDraft(
            dragCrop(s.draft, "move", nudge[0] / s.picture.w, nudge[1] / s.picture.h, s.picture.w, s.picture.h),
          );
        } else if (e.key === " " && !t.closest("button")) s.player.toggle();
        else return;
        e.preventDefault();
        return;
      }
      if (e.key === "Escape" && s.pickingAspect) s.closeAspect();
      else if (e.key === "f" || e.key === "F") s.toggleFullscreen();
      else if ((e.key === "c" || e.key === "C") && s.canCrop) s.startCrop();
      else if (s.url && e.key === " " && !t.closest("button")) s.player.toggle();
      else if (s.url && e.key === "ArrowLeft" && !t.closest("[role=slider]")) {
        const cur = s.player.el ? s.player.el.currentTime : s.getTime ? s.getTime() : s.player.time;
        s.player.seek(cur - 5);
      } else if (s.url && e.key === "ArrowRight" && !t.closest("[role=slider]")) {
        const cur = s.player.el ? s.player.el.currentTime : s.getTime ? s.getTime() : s.player.time;
        s.player.seek(cur + 5);
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
