import { useCallback, useRef, useState } from "react";
import type { Faces } from "../faces";
import type { FromFaces, ToFaces } from "../worker/faces.worker";
import { useIdleWorker } from "./useIdleWorker";
import type { TimeRange } from "./useTranscriber";
import { formatNumber, T } from "../i18n";

/** Unload and terminate the idle face worker after 20s so its ONNX/WASM heap is reclaimed. */
const IDLE_MS = 20_000;

export type FacesState =
  | { status: "idle" }
  | { status: "download"; loaded: number; total: number }
  | { status: "running"; done: number }
  | { status: "error"; message: string };

/** What a running scan shows: its label and how far along it is (0..1); null when none runs. */
export function facesProgress(s: FacesState): { label: string; value: number } | null {
  if (s.status === "download") {
    const value = s.loaded / (s.total || 1);
    return { label: T.faces.downloading(Math.floor(value * 100)), value };
  }
  if (s.status === "running")
    return { label: `${T.faces.scanning} ${formatNumber(Math.floor(s.done * 100) / 100, { style: "percent" })}`, value: s.done };
  return null;
}

/** Finds the faces of the open video in their own worker, shut down when idle. */
export function useFaces() {
  const onDone = useRef<((f: Faces) => void) | null>(null);
  const [state, setState] = useState<FacesState>({ status: "idle" });

  const { jobId, ensure, post, armIdle } = useIdleWorker<FromFaces>({
    create: () => new Worker(new URL("../worker/faces.worker.ts", import.meta.url), { type: "module" }),
    locale: true,
    idleMs: IDLE_MS,
    unload: true,
    isBusy: () => !!onDone.current,
    onMessage: (m) => {
      if (m.type === "unloaded") return;
      if (m.jobId !== jobId.current) return;
      switch (m.type) {
        case "download":
          setState({ status: "download", loaded: m.loaded, total: m.total });
          break;
        case "progress":
          setState({ status: "running", done: m.done });
          break;
        case "done": {
          const then = onDone.current;
          onDone.current = null;
          setState({ status: "idle" });
          armIdle();
          then?.(m.faces);
          break;
        }
        case "cancelled":
          setState({ status: "idle" });
          armIdle();
          break;
        case "error":
          onDone.current = null;
          setState({ status: "error", message: m.message });
          armIdle();
          break;
      }
    },
    onCrash: (message) => {
      onDone.current = null;
      setState({ status: "error", message });
    },
  });

  /** The faces of `span` of `file`; `then` gets them, unless another call or cancel() came first. */
  const scan = useCallback(
    (file: File, span: TimeRange, then: (f: Faces) => void) => {
      const w = ensure();
      w.postMessage({ type: "cancel", jobId: jobId.current } satisfies ToFaces);
      const id = ++jobId.current;
      onDone.current = then;
      setState({ status: "running", done: 0 });
      w.postMessage({ type: "faces", jobId: id, file, start: span.start, end: span.end } satisfies ToFaces);
    },
    [ensure, jobId],
  );

  const cancel = useCallback(() => {
    post({ type: "cancel", jobId: jobId.current } satisfies ToFaces);
    jobId.current++;
    onDone.current = null;
    setState({ status: "idle" });
    armIdle();
  }, [post, jobId, armIdle]);

  return { state, scan, cancel };
}
