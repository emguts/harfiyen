import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Word } from "../engine";
import { modelInfo } from "../models";
import { plainWord } from "../punct/turkish";
import { transcriptLang } from "./lang";
import { writeNumbers, type NumberMode } from "./numbers";
import { readStorage, writeStorage } from "./storage";
import type { UndoEntry } from "./useUndoHistory";
import type { Job } from "./useTranscriber";
import { countFixes, fixWords, joinTerms, useMyTerms, type Term } from "./vocabulary";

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
  terms,
}: {
  job: Job | null;
  /** The project's words the models do not know; the user's own are added to them. */
  terms: Term[];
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
  /** The project's words and the user's own, for the open transcript's language. */
  const mine = useMyTerms();
  const termsLang = transcriptLang(job?.options.lang, job?.detectedLang);
  const allTerms = useMemo(() => joinTerms(terms, mine, termsLang), [terms, mine, termsLang]);
  /** `list` put right by the custom words: misheard forms, spelling, a name's apostrophe. */
  const withTerms = useCallback(
    (list: Word[]) => (allTerms.length ? fixWords(list, allTerms, termsLang) : list),
    [allTerms, termsLang],
  );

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
      setWords(withTerms(withDigits(source.map((w, i) => ({ ...w, text: keep(w.text, written[i]) })))));
    } catch {
      // Shown in the status bar; the transcript stays as it was.
    }
  }, [job, markPunctuated, punctuate, pushUndo, setWords, withDigits, withTerms]);

  const applyNumbers = useCallback(() => {
    if (!job || job.status !== "done" || !job.words.length || numberMode === "keep") return;
    markPunctuated(job.id);
    const next = withDigits(job.words);
    if (next.every((w, i) => w === job.words[i])) return;
    pushUndo({ jobId: job.id, en: false, words: job.words });
    setWords(next);
  }, [job, numberMode, markPunctuated, withDigits, pushUndo, setWords]);

  // The custom words on the open transcript (the "Metne uygula" button), one undo.
  const applyTerms = useCallback(() => {
    if (!job || job.status !== "done" || !job.words.length) return;
    const next = withTerms(job.words);
    if (next === job.words) return;
    pushUndo({ jobId: job.id, en: false, words: job.words });
    setWords(next);
  }, [job, pushUndo, setWords, withTerms]);
  /** How many words "Metne uygula" would change; null without a finished transcript. */
  const termFixes = useMemo(
    () =>
      job && job.status === "done" && job.words.length
        ? allTerms.length
          ? countFixes(job.words, withTerms(job.words))
          : 0
        : null,
    [job, allTerms, withTerms],
  );

  // Whisper punctuates by itself; numbers are written the chosen way for every model, and the custom words put
  // right; all in one undo.
  useEffect(() => {
    if (job?.status !== "done" || !job.words.length || punctuated.current.has(job.id)) return;
    if (autoPunct && !modelInfo(job.model).punctuates) {
      void applyPunct();
      return;
    }
    markPunctuated(job.id);
    // The number rules are Turkish.
    const digits = numberMode !== "keep" && transcriptLang(job.options.lang, job.detectedLang) === "tr";
    const next = withTerms(digits ? withDigits(job.words) : job.words);
    if (next.length === job.words.length && next.every((w, i) => w === job.words[i])) return;
    pushUndo({ jobId: job.id, en: false, words: job.words });
    setWords(next);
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
    markPunctuated,
    withDigits,
    withTerms,
    pushUndo,
    setWords,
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
    applyTerms,
    termFixes,
  };
}
