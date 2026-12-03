// Downloads the models the web app serves from its bucket (scripts/upload_models.py). Each folder has a manifest,
// model.json, that lists its files with their sizes; the files come first and the manifest last, so a folder with
// its manifest is whole. A file is written beside its place as `.part`, resumed after a break, and moved in place
// only when its size is the manifest's.

import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CANCELLED, signal, throwIfCancelled } from "./jobs";
import { downloadRoot, isReady, UNITS, type Unit } from "./models";
import type { Progress } from "./pipeline";

const DEFAULT_BASE = "https://cdn.harfiyen.dev/models";
const base = () => (process.env.HARFIYEN_MODELS_URL || DEFAULT_BASE).replace(/\/+$/, "");

/** Abort a stalled HTTP response or body stream after this many ms with no data. */
const STALL_MS = 30_000;

// Models the public host does not carry (yet): pinned on Hugging Face, matching electron/models.js.
const VOCALS_HF = "https://huggingface.co/audiojs/mel-roformer/resolve/c1aba02c00a0bee852d6754fe6ede8164f90a4b3";
const FALLBACK_MANIFEST: Record<string, { files: Record<string, number>; [key: string]: unknown }> = {
  "mel-roformer": {
    name: "mel-roformer",
    sampleRate: 44100,
    nFft: 2048,
    hop: 441,
    segment: 352800,
    step: 0.5,
    fade: 0.1,
    files: { "mel-roformer.fp16.onnx": 464050097 },
  },
};
const FALLBACK_URLS: Record<string, string> = {
  "mel-roformer/mel-roformer.fp16.onnx": `${VOCALS_HF}/mel-roformer.fp16.onnx`,
};

interface Item {
  url: string;
  fallbackUrl?: string;
  inline?: string;
  path: string;
  size: number;
}

export interface Plan {
  units: Unit[];
  /** Everything still to fetch, the manifests last in each folder. */
  items: Item[];
  bytes: number;
  root: string;
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

function sleepCancelable(ms: number): Promise<void> {
  const sig = signal();
  if (sig?.aborted) return Promise.reject(new Error(CANCELLED));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error(CANCELLED));
    };
    const timer = setTimeout(() => {
      sig?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    sig?.addEventListener("abort", onAbort, { once: true });
  });
}

async function manifest(unit: Unit): Promise<{ files: Record<string, number>; inline?: string }> {
  const url = `${base()}/${unit.dir}/${unit.probe}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) }).catch((e) => {
    throw new Error(`Model sunucusuna ulaşılamadı (${url}): ${reason(e)}. İnternet bağlantısını kontrol et.`);
  });
  if (res.status === 404 && FALLBACK_MANIFEST[unit.dir]) {
    const fb = FALLBACK_MANIFEST[unit.dir];
    return { files: fb.files, inline: JSON.stringify(fb) };
  }
  if (!res.ok) throw new Error(`${unit.name} model sunucusunda bulunamadı (${res.status}): ${url}`);
  const files = ((await res.json()) as { files?: Record<string, number> }).files;
  if (!files) throw new Error(`${unit.name} için dosya listesi okunamadı.`);
  return { files };
}

const sizeOf = (path: string) => {
  try {
    return statSync(path).size;
  } catch {
    return -1;
  }
};

/** What downloading these units would fetch. Units already on disk are left out. */
export async function plan(ids: string[]): Promise<Plan> {
  const root = downloadRoot();
  const units = [...new Set(ids)].map((id) => UNITS[id]).filter((u) => !isReady(u.id));
  const items: Item[] = [];
  for (const unit of units) {
    const { files, inline } = await manifest(unit);
    const names = unit.files ?? Object.keys(files);
    for (const n of names) {
      if (!(n in files)) throw new Error(`${unit.name}: ${n} model sunucusundaki listede yok.`);
      const path = join(root, unit.dir, n);
      if (sizeOf(path) !== files[n]) {
        const fallbackUrl = FALLBACK_URLS[`${unit.dir}/${n}`];
        items.push({ url: `${base()}/${unit.dir}/${n}`, ...(fallbackUrl && { fallbackUrl }), path, size: files[n] });
      }
    }
    const path = join(root, unit.dir, unit.probe);
    items.push({ url: `${base()}/${unit.dir}/${unit.probe}`, ...(inline !== undefined && { inline }), path, size: -1 });
  }
  return { units, items, bytes: items.reduce((n, i) => n + Math.max(0, i.size), 0), root };
}

const freeBytes = (dir: string) => {
  try {
    mkdirSync(dir, { recursive: true });
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return Infinity;
  }
};

/** One file, resumed from its `.part` if there is one. Throws when the size is not the manifest's. */
async function fetchFile(item: Item, onBytes: (n: number) => void): Promise<void> {
  mkdirSync(dirname(item.path), { recursive: true });
  const part = `${item.path}.part`;
  if (item.inline !== undefined) {
    writeFileSync(part, item.inline, "utf8");
    renameSync(part, item.path);
    return;
  }
  let have = sizeOf(part);
  if (item.size >= 0 && have > item.size) have = -1;
  if (item.size >= 0 && have === item.size) return void renameSync(part, item.path);

  const jobSig = signal();
  const ctrl = new AbortController();
  let stalled = false;
  const onJobAbort = () => ctrl.abort(new Error(CANCELLED));
  if (jobSig?.aborted) throw new Error(CANCELLED);
  jobSig?.addEventListener("abort", onJobAbort, { once: true });

  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const resetStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stalled = true;
      ctrl.abort(new Error("Bağlantı zaman aşımına uğradı."));
    }, STALL_MS);
  };

  try {
    const reqOpts: RequestInit = { headers: have > 0 ? { Range: `bytes=${have}-` } : undefined, signal: ctrl.signal };
    let url = item.url;
    resetStall();
    let res = await fetch(url, reqOpts);
    if (res.status === 404 && item.fallbackUrl) {
      url = item.fallbackUrl;
      resetStall();
      res = await fetch(url, reqOpts);
    }
    if (!res.ok || !res.body) throw new Error(`${url} indirilemedi (${res.status}).`);
    const resumed = res.status === 206 && have > 0;
    if (resumed) onBytes(have);
    const out = createWriteStream(part, { flags: resumed ? "a" : "w" });
    const body = Readable.fromWeb(res.body as never);
    const onCtrlAbort = () => body.destroy(stalled ? new Error("Bağlantı zaman aşımına uğradı.") : new Error(CANCELLED));
    ctrl.signal.addEventListener("abort", onCtrlAbort, { once: true });
    body.on("data", (c: Buffer) => {
      resetStall();
      onBytes(c.length);
    });
    resetStall();
    try {
      await pipeline(body, out);
    } finally {
      ctrl.signal.removeEventListener("abort", onCtrlAbort);
    }
    const got = sizeOf(part);
    if (item.size >= 0 && got !== item.size) throw new Error(`${url}: beklenen ${item.size} bayt, gelen ${got}.`);
    renameSync(part, item.path);
  } catch (e) {
    if (jobSig?.aborted) throw new Error(CANCELLED);
    if (stalled) throw new Error(`${item.url}: ${STALL_MS / 1000} saniye boyunca veri gelmedi.`);
    throw e;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    jobSig?.removeEventListener("abort", onJobAbort);
  }
}

/** Downloads the plan. The manifest of a folder is its last file, so a break leaves no folder that looks whole. */
export async function download(p: Plan, progress: Progress): Promise<void> {
  const need = p.bytes * 1.1;
  const free = freeBytes(p.root);
  if (free < need) {
    throw new Error(`Diskte yer yok: ${Math.ceil(need / 1e6)} MB gerekiyor, ${Math.floor(free / 1e6)} MB boş (${p.root}).`);
  }
  let done = 0;
  for (const item of p.items) {
    throwIfCancelled();
    const before = done;
    let tries = 0;
    for (;;) {
      done = before;
      try {
        await fetchFile(item, (n) => {
          done += n;
          progress(Math.min(1, done / Math.max(1, p.bytes)), `model indiriliyor (${Math.round(done / 1e6)} / ${Math.round(p.bytes / 1e6)} MB)`);
        });
        break;
      } catch (e) {
        if (signal()?.aborted) throw new Error(CANCELLED);
        if (++tries >= 3) throw new Error(`İndirme yarıda kaldı: ${reason(e)}. Aynı komut tekrar çalıştırılırsa kaldığı yerden devam eder.`);
        await sleepCancelable(1000 * 2 ** (tries - 1));
      }
    }
    if (item.size < 0) done = before;
    if (!existsSync(item.path)) throw new Error(`${item.path} yazılamadı.`);
  }
}
