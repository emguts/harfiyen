import { useCallback, useEffect, useRef } from "react";
import { unloadAndTerminate } from "./terminateWorker";
import { T, tellWorkerLocale } from "../i18n";

/** What the user sees when a worker could not start or died mid-job. */
export const WORKER_CRASHED = T.errors.workerCrashed;

/** The worker's own words, if it gave any, after the general message. */
export function crashMessage(ev: Event): string {
  const detail = ev instanceof ErrorEvent && ev.message ? ev.message : "";
  return detail ? `${WORKER_CRASHED} (${detail})` : WORKER_CRASHED;
}

/**
 * Calls `onCrash` once if `w` fails to load (a missing chunk after an update, a CSP refusal, out of
 * memory), throws outside a message handler, or sends a message that cannot be read.
 */
export function watchWorker(w: Worker, onCrash: (message: string) => void): void {
  let crashed = false;
  const crash = (ev: Event) => {
    if (crashed) return;
    crashed = true;
    ev.preventDefault();
    onCrash(crashMessage(ev));
  };
  w.onerror = crash;
  w.onmessageerror = crash;
}

export interface IdleWorkerOptions<From> {
  /** Starts a new worker, e.g. `new Worker(new URL("../worker/x.worker.ts", import.meta.url), { type: "module" })`. */
  create: () => Worker;
  /** The worker reads its messages from i18n/worker: it is sent the interface language first. */
  locale?: boolean;
  /** How long the worker may sit idle before it is shut down. */
  idleMs: number;
  /** Free ONNX/WebGPU in the worker before terminating it (it answers "unload"), instead of a plain terminate. */
  unload?: boolean;
  /** True while the worker must stay up: idle shutdown waits. */
  isBusy?: () => boolean;
  /** Each message from the current worker (messages from a replaced one are dropped). */
  onMessage: (data: From, w: Worker) => void;
  /** The worker failed and is gone; end the job and say why. The next `ensure` starts a fresh one. */
  onCrash: (message: string) => void;
}

/**
 * A worker started on first use and shut down after `idleMs` with nothing to do, with a job counter
 * so late answers from a stopped job can be told apart. A worker that fails to load or crashes is
 * dropped and reported through `onCrash`, so no job is left waiting for it forever.
 */
export function useIdleWorker<From>(opts: IdleWorkerOptions<From>) {
  const worker = useRef<Worker | null>(null);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jobId = useRef(0);
  // The latest callbacks, so the functions below stay the same across renders.
  const o = useRef(opts);
  o.current = opts;

  const clearIdle = useCallback(() => {
    if (idleTimer.current !== null) {
      clearTimeout(idleTimer.current);
      idleTimer.current = null;
    }
  }, []);

  /** Shut the worker down now, whatever it is doing; `crashed`: it cannot answer an unload. */
  const release = useCallback(
    (crashed = false) => {
      clearIdle();
      const w = worker.current;
      worker.current = null;
      if (!w) return;
      w.onmessage = null;
      w.onerror = null;
      w.onmessageerror = null;
      if (o.current.unload && !crashed) unloadAndTerminate(w);
      else w.terminate();
    },
    [clearIdle],
  );

  /** Shut the worker down after `idleMs` unless it gets work (or is busy) by then. */
  const armIdle = useCallback(() => {
    clearIdle();
    if (!worker.current || o.current.isBusy?.()) return;
    idleTimer.current = setTimeout(() => {
      idleTimer.current = null;
      if (!o.current.isBusy?.()) release();
    }, o.current.idleMs);
  }, [clearIdle, release]);

  /** The running worker, started if there is none; idle shutdown is put off. */
  const ensure = useCallback(() => {
    clearIdle();
    if (worker.current) return worker.current;
    const w = o.current.create();
    // The worker's messages follow the interface language.
    if (o.current.locale) tellWorkerLocale(w);
    w.onmessage = (ev: MessageEvent<From>) => {
      if (worker.current === w) o.current.onMessage(ev.data, w);
    };
    watchWorker(w, (message) => {
      if (worker.current !== w) return;
      release(true);
      o.current.onCrash(message);
    });
    worker.current = w;
    return w;
  }, [clearIdle, release]);

  /** Posts to the running worker, if any (a cancel needs no new worker). */
  const post = useCallback((m: unknown, transfer: Transferable[] = []) => {
    worker.current?.postMessage(m, transfer);
  }, []);

  useEffect(() => () => release(), [release]);

  return { worker, jobId, ensure, post, armIdle, clearIdle, release };
}
