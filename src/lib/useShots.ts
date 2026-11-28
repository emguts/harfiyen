import { useCallback, useEffect, useRef, useState } from "react";
import type { FromShots, ToShots } from "../worker/shots.worker";
import { readStorage, writeStorage } from "./storage";

/** Looking for shot changes: not asked yet, under way, finished, or not possible for this file here. */
export type ShotsState =
  | { status: "idle" }
  | { status: "running"; progress: number; cuts: number[] }
  | { status: "done"; cuts: number[] }
  | { status: "error" };

const AUTO_KEY = "harfiyen.autoShots";
/** Terminate the idle shots worker after 15s so decoder/WASM memory is reclaimed. */
const IDLE_MS = 15_000;

/** Whether shot changes are looked for as soon as a video opens (remembered; on unless turned off). */
export function useAutoShots(): [boolean, (on: boolean) => void] {
  const [auto, setAuto] = useState(() => readStorage(AUTO_KEY) !== "0");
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
  const worker = useRef<Worker | null>(null);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextId = useRef(1);
  const [state, setState] = useState<ShotsState>({ status: "idle" });

  const clearIdle = useCallback(() => {
    if (idleTimer.current !== null) {
      clearTimeout(idleTimer.current);
      idleTimer.current = null;
    }
  }, []);

  const armIdle = useCallback(() => {
    clearIdle();
    if (!worker.current) return;
    idleTimer.current = setTimeout(() => {
      idleTimer.current = null;
      worker.current?.terminate();
      worker.current = null;
    }, IDLE_MS);
  }, [clearIdle]);

  useEffect(
    () => () => {
      clearIdle();
      worker.current?.terminate();
      worker.current = null;
    },
    [clearIdle],
  );

  const cancel = useCallback(() => {
    nextId.current++;
    worker.current?.postMessage({ type: "stop" } satisfies ToShots);
    setState({ status: "idle" });
    armIdle();
  }, [armIdle]);
  useEffect(() => cancel(), [file, cancel]);

  const find = useCallback(() => {
    if (!file) return;
    clearIdle();
    const w = (worker.current ??= new Worker(new URL("../worker/shots.worker.ts", import.meta.url), { type: "module" }));
    const id = nextId.current++;
    setState({ status: "running", progress: 0, cuts: [] });
    w.onmessage = (ev: MessageEvent<FromShots>) => {
      if (worker.current !== w) return;
      const m = ev.data;
      if (m.id !== id) return;
      if ("error" in m) {
        setState({ status: "error" });
        armIdle();
      } else {
        setState(m.done ? { status: "done", cuts: m.cuts } : { status: "running", progress: m.progress, cuts: m.cuts });
        if (m.done) armIdle();
      }
    };
    w.postMessage({ type: "read", id, file } satisfies ToShots);
  }, [file, clearIdle, armIdle]);

  // Once per file: a search stopped by hand is not started again until another file opens.
  const autoFor = useRef<File | null>(null);
  useEffect(() => {
    if (!auto || !file || autoFor.current === file) return;
    autoFor.current = file;
    find();
  }, [auto, file, find]);

  return { state, find, cancel };
}
