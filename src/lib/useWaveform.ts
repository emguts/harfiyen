import { useEffect, useRef, useState } from "react";
import type { FromWave, ToWave } from "../worker/wave.worker";
import { setSharedPcm } from "./sharedPcm";
import { useIdleWorker } from "./useIdleWorker";

/** Terminate the idle waveform worker after 15s so its mediabunny/WASM heap is reclaimed. */
const IDLE_MS = 15_000;

/**
 * The file's waveform (peaks per PEAK_STEP), read in a worker as soon as the
 * file opens and filled in as it is read; null before the first part arrives,
 * or when this browser cannot read the file's audio here. Once read to its end, the decoded audio
 * is kept for transcription and diarization (src/lib/sharedPcm.ts).
 */
export function useWaveform(file: File | null): Float32Array | null {
  const [peaks, setPeaks] = useState<Float32Array | null>(null);

  const reading = useRef<File | null>(null);

  const { jobId, ensure, post, armIdle } = useIdleWorker<FromWave>({
    create: () => new Worker(new URL("../worker/wave.worker.ts", import.meta.url), { type: "module" }),
    idleMs: IDLE_MS,
    onMessage: (m) => {
      if (m.id !== jobId.current) return;
      if ("error" in m) {
        setPeaks(null);
        armIdle();
      } else {
        setPeaks(m.peaks);
        if (m.done) {
          if (m.pcm) {
            setSharedPcm(reading.current, m.pcm);
            console.debug(`[harfiyen] audio decoded once in ${m.elapsed.toFixed(2)} s`);
          }
          armIdle();
        }
      }
    },
    // No waveform then, as for a file this browser cannot read; the next file starts a fresh worker.
    onCrash: () => {
      jobId.current++;
      setPeaks(null);
    },
  });

  useEffect(() => {
    setPeaks(null);
    setSharedPcm(null, null);
    reading.current = file;
    const id = ++jobId.current;
    if (!file) {
      post({ type: "stop" } satisfies ToWave);
      armIdle();
      return;
    }
    ensure().postMessage({ type: "read", id, file } satisfies ToWave);
  }, [file, jobId, ensure, post, armIdle]);

  return peaks;
}
