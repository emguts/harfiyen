// Long work runs as a job: models share buffers, so one job at a time, in the order asked.
// A tool call waits for its job (reporting progress) or returns the id to poll with job_status.

import { AsyncLocalStorage } from "node:async_hooks";

export type JobState = "queued" | "running" | "done" | "error" | "cancelled";

export interface Job {
  id: string;
  tool: string;
  state: JobState;
  /** 0..1 */
  progress: number;
  message: string;
  result?: string;
  error?: string;
  started: number;
}

export type Report = (share: number, message?: string) => void;

export const CANCELLED = "İptal edildi.";

const MAX_FINISHED_JOBS = 100;

interface ActiveJobContext {
  signal: AbortSignal;
  token: symbol;
  cleanups: Set<() => void>;
}

const jobs = new Map<string, Job>();
const controllers = new Map<string, AbortController>();
const completions = new Map<string, Promise<Job>>();
const activeContext = new AsyncLocalStorage<ActiveJobContext>();
let chain: Promise<void> = Promise.resolve();
let counter = 0;

function isTerminal(state: JobState): boolean {
  return state === "done" || state === "error" || state === "cancelled";
}

function pruneJobs() {
  let finished = 0;
  for (const j of jobs.values()) {
    if (isTerminal(j.state)) finished++;
  }
  if (finished <= MAX_FINISHED_JOBS) return;
  let drop = finished - MAX_FINISHED_JOBS;
  for (const [id, j] of jobs) {
    if (drop <= 0) break;
    if (isTerminal(j.state)) {
      jobs.delete(id);
      completions.delete(id);
      drop--;
    }
  }
}

/** The AbortSignal of the job running in the current async call chain, if any. */
export const signal = () => activeContext.getStore()?.signal;

/** Unique token for the job running in the current async call chain, if any. */
export const jobToken = () => activeContext.getStore()?.token;

/** Registers a cleanup callback invoked when the current job finishes (done, error, or cancelled). */
export function onJobEnd(fn: () => void): boolean {
  const ctx = activeContext.getStore();
  if (!ctx) return false;
  ctx.cleanups.add(fn);
  return true;
}

export function throwIfCancelled() {
  if (signal()?.aborted) throw new Error(CANCELLED);
}

export function start(tool: string, work: (report: Report) => Promise<string>, onProgress?: (job: Job) => void): { job: Job; done: Promise<Job> } {
  const job: Job = { id: `j${++counter}`, tool, state: "queued", progress: 0, message: "sırada", started: Date.now() };
  const ctrl = new AbortController();
  jobs.set(job.id, job);
  controllers.set(job.id, ctrl);
  const done = chain.then(async () => {
    const cleanups = new Set<() => void>();
    const ctx: ActiveJobContext = { signal: ctrl.signal, token: Symbol(job.id), cleanups };
    try {
      if (ctrl.signal.aborted) return job;
      job.state = "running";
      job.message = "başladı";
      try {
        job.result = await activeContext.run(ctx, () =>
          work((share, message) => {
            if (ctrl.signal.aborted) throw new Error(CANCELLED);
            job.progress = share;
            if (message) job.message = message;
            onProgress?.(job);
          }),
        );
        job.state = "done";
        job.progress = 1;
      } catch (e) {
        if (ctrl.signal.aborted) {
          job.state = "cancelled";
          job.message = "iptal edildi";
          job.error = undefined;
        } else {
          job.state = "error";
          job.error = e instanceof Error ? e.message : String(e);
        }
      }
      return job;
    } finally {
      for (const fn of cleanups) {
        try {
          fn();
        } catch {
          // Ignore cleanup errors.
        }
      }
      cleanups.clear();
      controllers.delete(job.id);
      completions.delete(job.id);
      pruneJobs();
    }
  });
  chain = done.then(() => undefined, () => undefined);
  completions.set(job.id, done);
  return { job, done };
}

/** Waits up to `seconds` for a job to finish; returns immediately if already terminal or not found. */
export async function waitFor(id: string, seconds: number): Promise<Job | undefined> {
  const job = jobs.get(id);
  if (!job || seconds <= 0 || isTerminal(job.state)) return job;
  const done = completions.get(id);
  if (!done) return job;
  const ms = Math.min(60, Math.max(0, seconds)) * 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return jobs.get(id);
}

/** Cancels the given job, or the running / latest queued one when `id` is omitted. */
export function cancel(id?: string): Job {
  const job = id
    ? jobs.get(id)
    : ([...jobs.values()].find((j) => j.state === "running") ?? [...jobs.values()].reverse().find((j) => j.state === "queued"));
  if (!job) throw new Error(id ? `"${id}" kimlikli iş yok.` : "Çalışan ya da sırada bekleyen bir iş yok.");
  if (job.state === "running" || job.state === "queued") {
    job.state = "cancelled";
    job.message = "iptal edildi";
    controllers.get(job.id)?.abort();
  }
  return job;
}

/** Cancels every queued or running job (used on server shutdown). */
export function cancelAll(): void {
  for (const job of jobs.values()) {
    if (job.state === "running" || job.state === "queued") {
      job.state = "cancelled";
      job.message = "iptal edildi";
      controllers.get(job.id)?.abort();
    }
  }
}

export const get = (id: string) => jobs.get(id);
export const list = () => [...jobs.values()].reverse();

export const describe = (j: Job) =>
  `${j.id} (${j.tool}): ${j.state}${j.state === "running" || j.state === "queued" ? ` %${Math.round(j.progress * 100)} · ${j.message}` : ""}` +
  `${j.state === "error" ? ` · ${j.error}` : ""}${j.state === "done" ? `\n${j.result}` : ""}`;
