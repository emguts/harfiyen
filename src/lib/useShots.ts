import { useCallback, useEffect, useRef, useState } from "react";
import type { FromShots, ToShots } from "../worker/shots.worker";

/** Looking for shot changes: not asked yet, under way, finished, or not possible for this file here. */
export type ShotsState =
  | { status: "idle" }
  | { status: "running"; progress: number; cuts: number[] }
  | { status: "done"; cuts: number[] }
  | { status: "error" };

/**
 * The video's shot changes, found in a worker when `find` is called (it decodes every frame, so not
 * by itself); forgotten when the file changes.
 */
export function useShots(file: File | null): { state: ShotsState; find: () => void; cancel: () => void } {
  const worker = useRef<Worker | null>(null);
  const nextId = useRef(1);
  const [state, setState] = useState<ShotsState>({ status: "idle" });

  useEffect(() => () => worker.current?.terminate(), []);

  const cancel = useCallback(() => {
    worker.current?.postMessage({ type: "stop" } satisfies ToShots);
    setState({ status: "idle" });
  }, []);
  useEffect(() => cancel(), [file, cancel]);

  const find = useCallback(() => {
    if (!file) return;
    const w = (worker.current ??= new Worker(new URL("../worker/shots.worker.ts", import.meta.url), { type: "module" }));
    const id = nextId.current++;
    setState({ status: "running", progress: 0, cuts: [] });
    w.onmessage = (ev: MessageEvent<FromShots>) => {
      const m = ev.data;
      if (m.id !== id) return;
      if ("error" in m) setState({ status: "error" });
      else setState(m.done ? { status: "done", cuts: m.cuts } : { status: "running", progress: m.progress, cuts: m.cuts });
    };
    w.postMessage({ type: "read", id, file } satisfies ToShots);
  }, [file]);

  return { state, find, cancel };
}
