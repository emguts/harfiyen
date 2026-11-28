// Shared LRU + idle-eviction cache for loaded ONNX models (speech, punct, MT, speakers, vocals, TTS).
// Keeps RAM/VRAM bounded, pins models used by an active job so sessions are never released mid-inference,
// and exposes releaseAllModels() to free ONNX weights before launching headless Chrome.

import { jobToken, onJobEnd } from "./jobs";

export interface Releasable {
  release?: () => Promise<void> | void;
  dispose?: () => Promise<void> | void;
}

/** Releases an ONNX model/engine if it exposes release() or dispose(), ignoring release errors. */
export async function releaseModel(model: unknown): Promise<void> {
  if (!model || typeof model !== "object") return;
  const r = model as Releasable;
  try {
    if (typeof r.release === "function") await r.release();
    else if (typeof r.dispose === "function") await r.dispose();
  } catch (err) {
    console.error("[harfiyen-mcp] model release hatası:", err instanceof Error ? err.message : err);
  }
}

interface Entry<T> {
  key: string;
  weightMb: number;
  lastUsed: number;
  promise: Promise<T>;
  value?: T;
  settled: boolean;
  evicted: boolean;
  activeJobs: Set<symbol>;
  onRelease?: (value: T) => Promise<void> | void;
}

const DEFAULT_MAX_MB = Math.max(512, Number(process.env.HARFIYEN_MODEL_CACHE_MB) || 2200);
const DEFAULT_IDLE_MS = Math.max(30_000, Number(process.env.HARFIYEN_MODEL_IDLE_MS) || 300_000);
const SWEEP_MS = 60_000;

export class ModelCache {
  private readonly entries = new Map<string, Entry<unknown>>();
  private readonly maxMb: number;
  private readonly idleMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(maxMb = DEFAULT_MAX_MB, idleMs = DEFAULT_IDLE_MS) {
    this.maxMb = maxMb;
    this.idleMs = idleMs;
  }

  private ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.evictIdle();
    }, SWEEP_MS);
    this.timer.unref();
  }

  private stopTimerIfEmpty() {
    if (this.entries.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private totalMb(): number {
    let sum = 0;
    for (const e of this.entries.values()) sum += e.weightMb;
    return sum;
  }

  /** Pins an entry to the currently executing job (if any) so neither idle sweep nor budget eviction releases it mid-inference. */
  private pinToCurrentJob(entry: Entry<unknown>) {
    const tok = jobToken();
    if (!tok || entry.activeJobs.has(tok)) return;
    entry.activeJobs.add(tok);
    onJobEnd(() => {
      entry.activeJobs.delete(tok);
      entry.lastUsed = Date.now();
      if (!entry.evicted && entry.activeJobs.size === 0 && this.totalMb() > this.maxMb) {
        void this.evictOverBudget();
      }
    });
  }

  private async evictEntry(entry: Entry<unknown>): Promise<void> {
    if (entry.evicted) return;
    entry.evicted = true;
    entry.activeJobs.clear();
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    this.stopTimerIfEmpty();
    if (entry.settled && entry.value !== undefined) {
      const val = entry.value;
      entry.value = undefined;
      if (entry.onRelease) {
        try {
          await entry.onRelease(val);
        } catch (err) {
          console.error(`[harfiyen-mcp] ${entry.key} kapatılamadı:`, err instanceof Error ? err.message : err);
        }
      } else {
        await releaseModel(val);
      }
    }
  }

  private async evictOverBudget(): Promise<void> {
    if (this.totalMb() <= this.maxMb) return;
    const candidates = [...this.entries.values()].filter((e) => e.settled && !e.evicted && e.activeJobs.size === 0);
    for (const entry of candidates) {
      await this.evictEntry(entry);
      if (this.totalMb() <= this.maxMb) break;
    }
  }

  private async evictFor(neededMb: number, keepKey: string): Promise<void> {
    if (this.totalMb() + neededMb <= this.maxMb) return;
    // Only evict settled entries that are NOT pinned by an active job.
    const candidates = [...this.entries.values()].filter(
      (e) => e.key !== keepKey && e.settled && !e.evicted && e.activeJobs.size === 0,
    );
    for (const entry of candidates) {
      await this.evictEntry(entry);
      if (this.totalMb() + neededMb <= this.maxMb) break;
    }
  }

  private async evictIdle(): Promise<void> {
    const cutoff = Date.now() - this.idleMs;
    // Never evict a model currently pinned by an active job (e.g., long transcription/dubbing > 5 min).
    const stale = [...this.entries.values()].filter(
      (e) => e.settled && !e.evicted && e.activeJobs.size === 0 && e.lastUsed < cutoff,
    );
    for (const entry of stale) await this.evictEntry(entry);
  }

  /** Gets or loads a model by key, pinning it for the current job and evicting older unpinned models when over budget. */
  get<T>(
    key: string,
    weightMb: number,
    load: () => Promise<T>,
    onRelease?: (value: T) => Promise<void> | void,
  ): Promise<T> {
    const existing = this.entries.get(key) as Entry<T> | undefined;
    if (existing && !existing.evicted) {
      existing.lastUsed = Date.now();
      this.entries.delete(key);
      this.entries.set(key, existing as Entry<unknown>);
      this.pinToCurrentJob(existing as Entry<unknown>);
      return existing.promise;
    }

    const entry: Entry<T> = {
      key,
      weightMb,
      lastUsed: Date.now(),
      promise: null as unknown as Promise<T>,
      settled: false,
      evicted: false,
      activeJobs: new Set(),
      onRelease,
    };
    this.pinToCurrentJob(entry as Entry<unknown>);

    const p = (async () => {
      await this.evictFor(weightMb, key);
      const val = await load();
      if (entry.evicted) {
        if (onRelease) await Promise.resolve(onRelease(val)).catch(() => {});
        else await releaseModel(val);
        return val;
      }
      entry.value = val;
      entry.settled = true;
      entry.lastUsed = Date.now();
      return val;
    })();

    entry.promise = p;
    this.entries.set(key, entry as Entry<unknown>);
    this.ensureTimer();
    p.catch(() => {
      if (this.entries.get(key) === (entry as Entry<unknown>)) {
        entry.activeJobs.clear();
        this.entries.delete(key);
        this.stopTimerIfEmpty();
      }
    });
    return p;
  }

  /** Releases all cached models and marks in-flight loads for immediate release upon completion. */
  async releaseAll(): Promise<void> {
    const all = [...this.entries.values()];
    this.entries.clear();
    this.stopTimerIfEmpty();
    await Promise.allSettled(all.map((entry) => this.evictEntry(entry)));
  }
}

export const modelCache = new ModelCache();

export const releaseAllModels = () => modelCache.releaseAll();
