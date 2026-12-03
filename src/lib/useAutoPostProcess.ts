import { useCallback, useEffect, useRef, useState } from "react";
import type { Word } from "../engine";
import { modelInfo } from "../models";
import { plainWord } from "../punct/turkish";
import { transcriptLang } from "./lang";
import { writeNumbers, type NumberMode } from "./numbers";
import { readStorage, writeStorage } from "./storage";
import type { UndoEntry } from "./useUndoHistory";
import type { Job } from "./useTranscriber";

const MAX_PUNCTUATED_IDS = 64;

/**
 * Automatic punctuation/capitalization (for non-punctuating models) and Turkish number formatting
 * once per finished transcript, guarded against stale async completions after job switch or edits.
 */
export function useAutoPostProcess({
  job,
  punctuate,
  setWords,
  pushUndo,
}: {
  job: Job | null;
  punctuate: (words: string[]) => Promise<string[]>;
  setWords: (words: Word[]) => void;
  pushUndo: (entry: UndoEntry) => void;
}) {
  const [autoPunct, setAutoPunct] = useState(() => readStorage("harfiyen.punct") !== "off");
  useEffect(() => {
    writeStorage("harfiyen.punct", autoPunct ? "on" : "off");
  }, [autoPunct]);

  const [numberMode, setNumberMode] = useState<NumberMode>(() => {
    const saved = readStorage("harfiyen.numbers");
    return saved === "all" || saved === "keep" ? saved : "rule";
  });
  useEffect(() => {
    writeStorage("harfiyen.numbers", numberMode);
  }, [numberMode]);

  // Jobs already punctuated or given digits (or opened from a project): not done again.
  const punctuated = useRef(new Set<number>());
  const latestJob = useRef(job);
  latestJob.current = job;

  const markPunctuated = useCallback((jobId: number) => {
    const s = punctuated.current;
    s.add(jobId);
    if (s.size > MAX_PUNCTUATED_IDS) {
      const oldest = s.values().next().value;
      if (oldest !== undefined) s.delete(oldest);
    }
  }, []);

  const unmarkPunctuated = useCallback((jobId: number) => {
    punctuated.current.delete(jobId);
  }, []);

  const withDigits = useCallback((list: Word[]) => writeNumbers(list, numberMode), [numberMode]);

  const applyPunct = useCallback(async () => {
    if (!job || job.status !== "done" || !job.words.length) return;
    const jobId = job.id;
    const source = job.words;
    markPunctuated(jobId);
    try {
      const written = await punctuate(source.map((w) => plainWord(w.text) || w.text));
      // Guard against job switch or user edits while punctuation model downloaded/ran.
      const cur = latestJob.current;
      if (!cur || cur.id !== jobId || cur.words !== source) return;
      // Words already in digits ("1923'te") keep their writing; only the punctuation after them changes.
      const keep = (old: string, now: string) =>
        /\d/.test(old)
          ? old.replace(/[.,;:!?…]+$/, "") + (/[.,;:!?…]+$/.exec(now)?.[0] ?? "")
          : now;
      pushUndo({ jobId, en: false, words: source });
      setWords(withDigits(source.map((w, i) => ({ ...w, text: keep(w.text, written[i]) }))));
    } catch {
      // Shown in the status bar; the transcript stays as it was.
    }
  }, [job, markPunctuated, punctuate, pushUndo, setWords, withDigits]);

  const applyNumbers = useCallback(() => {
    if (!job || job.status !== "done" || !job.words.length || numberMode === "keep") return;
    markPunctuated(job.id);
    const next = withDigits(job.words);
    if (next.every((w, i) => w === job.words[i])) return;
    pushUndo({ jobId: job.id, en: false, words: job.words });
    setWords(next);
  }, [job, numberMode, markPunctuated, withDigits, pushUndo, setWords]);

  useEffect(() => {
    if (job?.status !== "done" || !job.words.length || punctuated.current.has(job.id)) return;
    if (autoPunct && !modelInfo(job.model).punctuates) void applyPunct();
    // The number rules are Turkish.
    else if (numberMode !== "keep" && transcriptLang(job.options.lang, job.detectedLang) === "tr") applyNumbers();
  }, [
    autoPunct,
    numberMode,
    job?.status,
    job?.id,
    job?.model,
    job?.options.lang,
    job?.detectedLang,
    job?.words.length,
    applyPunct,
    applyNumbers,
  ]);

  return {
    autoPunct,
    setAutoPunct,
    numberMode,
    setNumberMode,
    markPunctuated,
    unmarkPunctuated,
    applyPunct,
    applyNumbers,
  };
}
