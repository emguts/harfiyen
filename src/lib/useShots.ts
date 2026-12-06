import { useCallback, useEffect, useRef, useState } from "react";
import type { FromShots, ToShots } from "../worker/shots.worker";
import { readStorage, writeStorage } from "./storage";
import { useIdleWorker } from "./useIdleWorker";

/** Looking for shot changes: not asked yet, under way, finished, or not possible for this file here. */
export type ShotsState =
  | { status: "idle" }
  | { status: "running"; progress: number; cuts: number[] }
  | { status: "done"; cuts: number[] }
  | { status: "error" };

const AUTO_KEY = "harfiyen.autoShots";
/** Terminate the idle shots worker after 15s so decoder/WASM memory is reclaimed. */
const IDLE_MS = 15_000;

/** Whether shot changes are looked for as soon as a video opens (remembered; off by default so opening a video never stalls the GPU). */
export function useAutoShots(): [boolean, (on: boolean) => void] {
  const [auto, setAuto] = useState(() => readStorage(AUTO_KEY) === "1");
  const set = useCallback((on: boolean) => {
    setAuto(on);
    writeStorage(AUTO_KEY, on ? "1" : "0");
  }, []);
  return [auto, set];
}

/**
 * The video's shot changes, found in a worker (it decodes every frame) when `find` is called, or by
 * itself once per file with `auto`; forgotten when the file changes.
 */
export function useShots(file: File | null, auto = false): { state: ShotsState; find: () => void; cancel: () => void } {
  const [state, setState] = useState<ShotsState>({ status: "idle" });

  const { jobId, ensure, post, armIdle } = useIdleWorker<FromShots>({
    create: () => new Worker(new URL("../worker/shots.worker.ts", import.meta.url), { type: "module" }),
    idleMs: IDLE_MS,
    onMessage: (m) => {
      if (m.id !== jobId.current) return;
      if ("error" in m) {
        setState({ status: "error" });
        armIdle();
      } else {
        setState(m.done ? { status: "done", cuts: m.cuts } : { status: "running", progress: m.progress, cuts: m.cuts });
        if (m.done) armIdle();
      }
    },
    onCrash: () => {
      jobId.current++;
      setState((s) => (s.status === "running" ? { status: "error" } : s));
    },
  });

  const cancel = useCallback(() => {
    jobId.current++;
    post({ type: "stop" } satisfies ToShots);
    setState({ status: "idle" });
    armIdle();
  }, [jobId, post, armIdle]);
  useEffect(() => cancel(), [file, cancel]);

  const find = useCallback(() => {
    if (!file) return;
    const w = ensure();
    const id = ++jobId.current;
    setState({ status: "running", progress: 0, cuts: [] });
    w.postMessage({ type: "read", id, file } satisfies ToShots);
  }, [file, ensure, jobId]);

  // Once per file: a search stopped by hand is not started again until another file opens.
  const autoFor = useRef<File | null>(null);
  useEffect(() => {
    if (!auto || !file || autoFor.current === file) return;
    autoFor.current = file;
    find();
  }, [auto, file, find]);

  return { state, find, cancel };
}
