import { useCallback, useEffect, useRef, useState } from "react";
import type { Word } from "../engine";
import type { FromMt, ToMt } from "../worker/mt.worker";
import { isMtLang } from "../engine/languages";
import { mtRoute } from "../models";
import { placeTranslation, sourceKey, splitSentences, type Translation, type TranslationLang } from "./translation";
import { unloadAndTerminate } from "./terminateWorker";

/** Unload and terminate the idle translation worker after 20s so its ONNX/WASM heap is reclaimed. */
const IDLE_MS = 20_000;

export type TranslateState =
  | { status: "idle" }
  | { status: "download"; loaded: number; total: number }
  | { status: "running"; done: number; total: number }
  | { status: "error"; message: string };

/** What a running translation shows: its label and how far along it is (0..1); null when none runs. */
export function translateProgress(s: TranslateState): { label: string; value: number } | null {
  if (s.status === "download") {
    const value = s.loaded / (s.total || 1);
    return { label: `Çeviri modeli indiriliyor %${Math.floor(value * 100)}`, value };
  }
  if (s.status === "running") {
    return s.done
      ? { label: `Çevriliyor ${s.done} / ${s.total}`, value: s.done / s.total }
      : { label: "Çeviri modeli hazırlanıyor", value: 0 };
  }
  return null;
}

/** The language a transcript in `from` is translated into unless another is chosen: English, or Turkish for English. */
export const translationLang = (from: string): TranslationLang => (from === "en" ? "tr" : "en");

/** Translates the transcript into its other language in its own worker, a sentence at a time. */
export function useTranslator() {
  const worker = useRef<Worker | null>(null);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jobId = useRef(0);
  const pending = useRef<{ words: Word[]; lang: TranslationLang; onDone: (t: Translation) => void } | null>(null);
  const sentences = useRef<ReturnType<typeof splitSentences>>([]);
  const [state, setState] = useState<TranslateState>({ status: "idle" });

  const clearIdle = useCallback(() => {
    if (idleTimer.current !== null) {
      clearTimeout(idleTimer.current);
      idleTimer.current = null;
    }
  }, []);

  const armIdle = useCallback(() => {
    clearIdle();
    if (!worker.current || pending.current) return;
    idleTimer.current = setTimeout(() => {
      idleTimer.current = null;
      if (pending.current) return;
      const w = worker.current;
      worker.current = null;
      if (w) {
        w.onmessage = null;
        unloadAndTerminate(w);
      }
    }, IDLE_MS);
  }, [clearIdle]);

  const ensureWorker = useCallback(() => {
    clearIdle();
    if (worker.current) return worker.current;
    const w = new Worker(new URL("../worker/mt.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (ev: MessageEvent<FromMt>) => {
      if (worker.current !== w) return;
      const m = ev.data;
      if (m.type === "unloaded") return;
      if (m.jobId !== jobId.current) return;
      switch (m.type) {
        case "download":
          setState({ status: "download", loaded: m.loaded, total: m.total });
          break;
        case "progress":
          setState({ status: "running", done: m.done, total: m.total });
          break;
        case "done": {
          const p = pending.current;
          const s = sentences.current;
          pending.current = null;
          sentences.current = [];
          setState({ status: "idle" });
          armIdle();
          if (p) {
            p.onDone({
              lang: p.lang,
              words: placeTranslation(p.words, s, m.texts),
              source: sourceKey(p.words),
            });
          }
          break;
        }
        case "cancelled":
          pending.current = null;
          sentences.current = [];
          setState({ status: "idle" });
          armIdle();
          break;
        case "error":
          pending.current = null;
          sentences.current = [];
          setState({ status: "error", message: m.message });
          armIdle();
          break;
      }
    };
    worker.current = w;
    return w;
  }, [clearIdle, armIdle]);

  useEffect(
    () => () => {
      clearIdle();
      pending.current = null;
      sentences.current = [];
      const w = worker.current;
      worker.current = null;
      if (w) {
        w.onmessage = null;
        unloadAndTerminate(w);
      }
    },
    [clearIdle],
  );

  /** `words` are in `from`, translated into `lang`. `onDone` gets the translation, unless another call or cancel() came first. */
  const translate = useCallback(
    (words: Word[], from: string, lang: TranslationLang, onDone: (t: Translation) => void) => {
      if (!isMtLang(from) || from === lang) return;
      const w = ensureWorker();
      w.postMessage({ type: "cancel", jobId: jobId.current } satisfies ToMt);
      const id = ++jobId.current;
      pending.current = { words, lang, onDone };
      sentences.current = splitSentences(words);
      setState({ status: "running", done: 0, total: sentences.current.length });
      w.postMessage({
        type: "translate",
        jobId: id,
        pairs: mtRoute(from, lang),
        sentences: sentences.current.map((s) => s.text),
      } satisfies ToMt);
    },
    [ensureWorker],
  );

  const cancel = useCallback(() => {
    worker.current?.postMessage({ type: "cancel", jobId: jobId.current } satisfies ToMt);
    jobId.current++;
    pending.current = null;
    sentences.current = [];
    setState({ status: "idle" });
    armIdle();
  }, [armIdle]);

  return { state, translate, cancel };
}
