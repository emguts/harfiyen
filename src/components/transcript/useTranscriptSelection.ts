import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { Cue } from "../../lib/cues";

export interface PaintPreview {
  target: boolean;
  indices: ReadonlySet<number>;
  min: number;
  max: number;
}

/**
 * Manages transcript word selection, Kurgu drag-paint coalescing (single undo step
 * committed on pointerup), and selection keyboard shortcuts (B, Enter, Shift+Enter, Delete/Backspace).
 */
export function useTranscriptSelection({
  listRef,
  wordCount,
  cues,
  hasSelectionActions,
  onSeek,
  onToggleWords,
  onBatchCommit,
  onToggleBleep,
  onSplitLine,
  onToggleBreak,
}: {
  listRef: RefObject<HTMLOListElement | null>;
  wordCount: number;
  cues: Cue[];
  hasSelectionActions: boolean;
  onSeek: (t: number) => void;
  onToggleWords?: (indices: number[], force?: boolean) => void;
  onBatchCommit?: (indices: number[], force: boolean) => void;
  onToggleBleep?: (indices: number[], force?: boolean) => void;
  onSplitLine?: (index: number) => void;
  onToggleBreak?: (index: number) => void;
}) {
  const [cutMode, setCutMode] = useState(false);
  const [selection, setSelection] = useState<[number, number] | null>(null);
  const [paint, setPaint] = useState<PaintPreview | null>(null);
  const paintRef = useRef<{ target: boolean; indices: Set<number>; min: number; max: number } | null>(null);

  useEffect(() => {
    if (!onToggleWords) {
      setCutMode(false);
      paintRef.current = null;
      setPaint(null);
    }
  }, [onToggleWords]);

  useEffect(() => {
    if (!hasSelectionActions) setSelection(null);
  }, [hasSelectionActions]);

  const commitPaintRef = useRef({ onBatchCommit, onToggleWords });
  commitPaintRef.current = { onBatchCommit, onToggleWords };

  const onPaintStart = useCallback((idx: number, targetCut: boolean) => {
    const indices = new Set([idx]);
    paintRef.current = { target: targetCut, indices, min: idx, max: idx };
    setSelection(null);
    setPaint({ target: targetCut, indices: new Set(indices), min: idx, max: idx });
  }, []);

  const onPaintMove = useCallback((idx: number) => {
    const p = paintRef.current;
    if (!p || p.indices.has(idx)) return;
    p.indices.add(idx);
    if (idx < p.min) p.min = idx;
    if (idx > p.max) p.max = idx;
    setPaint({ target: p.target, indices: new Set(p.indices), min: p.min, max: p.max });
  }, []);

  useEffect(() => {
    const finish = (commit: boolean) => {
      const p = paintRef.current;
      if (!p) return;
      paintRef.current = null;
      setPaint(null);
      if (commit && p.indices.size > 0) {
        const list = [...p.indices];
        const { onBatchCommit: batch, onToggleWords: toggle } = commitPaintRef.current;
        if (batch) batch(list, p.target);
        else toggle?.(list, p.target);
      }
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
    return () => {
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
    };
  }, []);

  const onWordClick = useCallback(
    (idx: number, start: number) => {
      // Ignore single-word click if user just finished selecting a multi-word range.
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().includes(" ")) return;
      setSelection([idx, idx]);
      onSeek(start);
    },
    [onSeek],
  );

  // Track native text selection across words inside the transcript list whenever ANY selection tool is enabled.
  useEffect(() => {
    if (!hasSelectionActions) return;
    const onSelect = () => {
      const sel = window.getSelection();
      const root = listRef.current;
      if (!sel || sel.isCollapsed || !root || !sel.rangeCount) return;
      const range = sel.getRangeAt(0);
      if (!root.contains(range.commonAncestorContainer)) return;
      const findIdx = (node: Node | null): number => {
        const el = (node instanceof HTMLElement ? node : node?.parentElement)?.closest<HTMLElement>("[data-word-index]");
        return el ? Number(el.dataset.wordIndex) : -1;
      };
      const a = findIdx(range.startContainer);
      const b = findIdx(range.endContainer);
      if (a >= 0 && b >= 0) {
        setSelection([Math.min(a, b), Math.max(a, b)]);
      }
    };
    document.addEventListener("selectionchange", onSelect);
    return () => document.removeEventListener("selectionchange", onSelect);
  }, [hasSelectionActions, listRef]);

  // Single ref-backed keydown listener for selection shortcuts (B, Enter, Shift+Enter, Delete/Backspace).
  const keyState = useRef({
    selection,
    wordCount,
    cues,
    onToggleBleep,
    onSplitLine,
    onToggleBreak,
    onToggleWords,
  });
  keyState.current = {
    selection,
    wordCount,
    cues,
    onToggleBleep,
    onSplitLine,
    onToggleBreak,
    onToggleWords,
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = keyState.current;
      if (!s.selection) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest("dialog")) return;
      const inField =
        !!t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.tagName === "SELECT" ||
          t.isContentEditable);
      if (inField) return;

      const [a, b] = s.selection;
      const selectedIndices = () => {
        const indices: number[] = [];
        for (let i = a; i <= b; i++) if (i >= 0 && i < s.wordCount) indices.push(i);
        return indices;
      };

      // B bleeps (or un-bleeps) the selected word or range of words.
      if (s.onToggleBleep && e.key.toLowerCase() === "b" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        const indices = selectedIndices();
        if (indices.length) {
          s.onToggleBleep(indices);
          window.getSelection()?.removeAllRanges();
        }
        return;
      }

      // Enter / Shift+Enter on non-button targets: split line or toggle row break.
      if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey && t?.tagName !== "BUTTON") {
        if (e.shiftKey) {
          if (!s.onToggleBreak || a <= 0 || a >= s.wordCount) return;
          e.preventDefault();
          s.onToggleBreak(a);
          window.getSelection()?.removeAllRanges();
          return;
        }
        if (!s.onSplitLine || a <= 0 || a >= s.wordCount || s.cues.some((c) => c.first === a)) return;
        e.preventDefault();
        s.onSplitLine(a);
        window.getSelection()?.removeAllRanges();
        return;
      }

      // Delete / Backspace cuts (or restores) the selected word or range of words.
      if (s.onToggleWords && (e.key === "Delete" || e.key === "Backspace")) {
        e.preventDefault();
        const indices = selectedIndices();
        if (indices.length) {
          s.onToggleWords(indices);
          window.getSelection()?.removeAllRanges();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return {
    cutMode,
    setCutMode,
    selection,
    paint,
    onPaintStart,
    onPaintMove,
    onWordClick,
  };
}
