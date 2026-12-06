import { useCallback, useRef, useState } from "react";
import type { CaptionSettings } from "../captions/style";
import type { Crop } from "./crop";
import type { JumpCut } from "./cuts";
import { cropOf, defaultTemplate, pictureSize, templateById, withLook, type Frame, type Template } from "./templates";
import { newProjectJumpCut, newProjectSettings } from "./useProjectLifecycle";
import type { Job } from "./useTranscriber";

/**
 * Templates on the open project: which one was put on last, "Geri al" for it, and a template's frame placed
 * once the picture's size is read. Also how a project starts: from the default template, or (with nothing
 * open) with what was set up before it.
 */
export function useProjectTemplates({
  job,
  settings,
  crop,
  jumpCut,
  setSettings,
  setJumpCut,
  changeSettings,
  changeJumpCut,
}: {
  job: Job | null;
  settings: CaptionSettings;
  crop: Crop | null;
  jumpCut: JumpCut;
  setSettings: (s: CaptionSettings) => void;
  setJumpCut: (j: JumpCut) => void;
  /** The user's own change (remembered for the next project, and the export made out of date). */
  changeSettings: (s: CaptionSettings) => void;
  changeJumpCut: (j: JumpCut) => void;
}) {
  /** The template last put on the open project (the default one, for a new project); null for none. */
  const [templateId, setTemplateId] = useState<string | null>(() => defaultTemplate()?.id ?? null);
  /** The project as it was before a template was put on it, for "Geri al"; null when there is nothing to undo. */
  const [beforeTemplate, setBeforeTemplate] = useState<{
    settings: CaptionSettings;
    crop: Crop | null;
    jumpCut: JumpCut;
    templateId: string | null;
  } | null>(null);
  /**
   * Bumped whenever a template's frame on its way should be dropped: another project opened, another
   * template put on, or the template undone. Only the latest frame is placed.
   */
  const frameTurn = useRef(0);
  /** The latest changeCrop (defined by the caller after this hook), for a frame worked out after the file is read. */
  const changeCropRef = useRef<(c: Crop | null) => void>(() => {});

  /** A template's frame, placed on `file` once its picture's size is read. */
  const placeFrame = useCallback((frame: Frame | null, file: File) => {
    const turn = frameTurn.current;
    pictureSize(file)
      .then((size) => {
        if (frameTurn.current === turn) changeCropRef.current(cropOf(frame, size));
      })
      .catch(() => {
        // Unreadable: no frame; the player reports the file's problem.
      });
  }, []);

  /** Another project opens: nothing to undo, and a frame on its way is for the one before. Returns the default template. */
  const beginProject = useCallback((fromTemplate: boolean): Template | null => {
    frameTurn.current++;
    setBeforeTemplate(null);
    const t = fromTemplate ? defaultTemplate() : null;
    setTemplateId(t?.id ?? null);
    return t;
  }, []);

  /**
   * A new project from a file or a recording. With nothing open, what was set up before it (from the
   * default template, or by hand) is for it, as the words written in are; otherwise it starts from the default
   * template. Returns the template whose frame it takes.
   */
  const startProject = useCallback((): Template | null => {
    if (!job) {
      frameTurn.current++;
      return templateById(templateId);
    }
    const t = beginProject(true);
    setSettings(newProjectSettings());
    setJumpCut(newProjectJumpCut());
    return t;
  }, [job, templateId, beginProject, setSettings, setJumpCut]);

  /** Puts a template's parts on the open project; the parts it does not have stay. "Geri al" brings back the rest. */
  const applyTemplate = (t: Template) => {
    frameTurn.current++;
    setBeforeTemplate({ settings, crop, jumpCut, templateId });
    setTemplateId(t.id);
    if (t.look) changeSettings(withLook(settings, t.look));
    if (t.jumpCut) changeJumpCut(t.jumpCut);
    // The frame is placed on the picture once its size is read; a recording has none to frame.
    if (t.frame !== undefined && job?.file && !job.live) {
      if (t.frame) placeFrame(t.frame, job.file);
      else changeCropRef.current(null);
    }
  };

  const undoTemplate = () => {
    if (!beforeTemplate) return;
    frameTurn.current++;
    changeSettings(beforeTemplate.settings);
    changeJumpCut(beforeTemplate.jumpCut);
    changeCropRef.current(beforeTemplate.crop);
    setTemplateId(beforeTemplate.templateId);
    setBeforeTemplate(null);
  };

  /** A template was saved from the open project: it is the one on it now. */
  const savedTemplate = (id: string) => {
    setTemplateId(id);
    setBeforeTemplate(null);
  };

  return {
    templateId,
    canUndo: !!beforeTemplate,
    changeCropRef,
    placeFrame,
    beginProject,
    startProject,
    applyTemplate,
    undoTemplate,
    savedTemplate,
  };
}
