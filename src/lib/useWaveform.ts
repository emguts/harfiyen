import { useEffect, useRef, useState } from "react";
import type { FromWave, ToWave } from "../worker/wave.worker";

/** Terminate the idle waveform worker after 15s so its mediabunny/WASM heap is reclaimed. */
const IDLE_MS = 15_000;

/**
 * The file's waveform (peaks per PEAK_STEP), read in a worker as soon as the
 * file opens and filled in as it is read; null before the first part arrives,
 * or when this browser cannot read the file's audio here.
 */
export function useWaveform(file: File | null): Float32Array | null {
  const worker = useRef<Worker | null>(null);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextId = useRef(1);
  const [peaks, setPeaks] = useState<Float32Array | null>(null);

  const clearIdle = () => {
    if (idleTimer.current !== null) {
      clearTimeout(idleTimer.current);
      idleTimer.current = null;
    }
  };

  const armIdle = () => {
    clearIdle();
    if (!worker.current) return;
    idleTimer.current = setTimeout(() => {
      idleTimer.current = null;
      worker.current?.terminate();
      worker.current = null;
    }, IDLE_MS);
  };

  useEffect(
    () => () => {
      clearIdle();
      worker.current?.terminate();
      worker.current = null;
    },
    [],
  );

  useEffect(() => {
    setPeaks(null);
    if (!file) {
      worker.current?.postMessage({ type: "stop" } satisfies ToWave);
      armIdle();
      return;
    }
    clearIdle();
    const w = (worker.current ??= new Worker(new URL("../worker/wave.worker.ts", import.meta.url), { type: "module" }));
    const id = nextId.current++;
    w.onmessage = (ev: MessageEvent<FromWave>) => {
      if (worker.current !== w) return;
      const m = ev.data;
      if (m.id !== id) return;
      if ("error" in m) {
        setPeaks(null);
        armIdle();
      } else {
        setPeaks(m.peaks);
        if (m.done) armIdle();
      }
    };
    w.postMessage({ type: "read", id, file } satisfies ToWave);
  }, [file]);

  return peaks;
}
