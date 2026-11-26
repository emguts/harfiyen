import { useCallback, useEffect, useRef, useState } from "react";
import type { FromShots, ToShots } from "../worker/shots.worker";

/** Looking for shot changes: not asked yet, under way, finished, or not possible for this file here. */
export type ShotsState =
  | { status: "idle" }
  | { status: "running"; progress: number; cuts: number[] }
  | { status: "done"; cuts: number[] }
  | { status: "error" };

const AUTO_KEY = "harfiyen.autoShots";

/** Whether shot changes are looked for as soon as a video opens (remembered; on unless turned off). */
export function useAutoShots(): [boolean, (on: boolean) => void] {
  const [auto, setAuto] = useState(() => {
    try {
      return localStorage.getItem(AUTO_KEY) !== "0";
    } catch {
      return true;
    }
  });
  const set = useCallback((on: boolean) => {
    setAuto(on);
    try {
      localStorage.setItem(AUTO_KEY, on ? "1" : "0");
    } catch {
      // Not remembered.
    }
  }, []);
  return [auto, set];
}

/**
 * The video's shot changes, found in a worker (it decodes every frame) when `find` is called, or by
 * itself once per file with `auto`; forgotten when the file changes.
 */
export function useShots(file: File | null, auto = false): { state: ShotsState; find: () => void; cancel: () => void } {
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

  // Once per file: a search stopped by hand is not started again until another file opens.
  const autoFor = useRef<File | null>(null);
  useEffect(() => {
    if (!auto || !file || autoFor.current === file) return;
    autoFor.current = file;
    find();
  }, [auto, file, find]);

  return { state, find, cancel };
}
