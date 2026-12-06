import { useEffect, useRef, useState } from "react";
import { captionStack, FONTS, fontById, loadCaptionFont, type FontId } from "../captions/fonts";
import { useUserFonts } from "../captions/userFonts";
import type { Word } from "../engine";
import type { GroundPreview } from "../lib/groundPreview";
import {
  backdropFor,
  KINETIC_PALETTES,
  KINETIC_STYLES,
  kineticPaletteById,
  KineticRenderer,
  kineticStyleById,
  type KineticBackdrop,
  type KineticChatMode,
  type KineticPaletteId,
  type KineticSettings,
  type KineticStyleId,
} from "../render/kinetic";
import { IconCheck } from "./icons";
import { OPT, OPT_TITLE, Select } from "./Select";
import { Hint, RowGroup, RowLabel, Section } from "./ui";
import { T } from "../i18n";

/** Four words, said one after another over 1.5 s. */
const SAMPLE_TIMES = [0, 0.35, 0.7, 1.0, 1.5];
const SAMPLE: Word[] = T.stylePicker.sample
  .split(" ")
  .map((text, i) => ({ text, start: SAMPLE_TIMES[i], end: SAMPLE_TIMES[i + 1] }));

const FRAME = { w: 280, h: 158 };

function KineticCard({
  id,
  label,
  selected,
  kinetic,
  chatMode,
  backdrop,
  still,
  onPick,
}: {
  id: KineticStyleId;
  label: string;
  selected: boolean;
  kinetic: KineticSettings;
  /** Only passed for the "sohbet" card so toggling bubble flow doesn't re-render the other 15 cards. */
  chatMode?: KineticChatMode;
  /** What the stage goes over; all but "stage" are the still behind the card. */
  backdrop: KineticBackdrop;
  still: string | null;
  onPick: () => void;
}) {
  const cardRef = useRef<HTMLButtonElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [fontTick, setFontTick] = useState(0);

  useEffect(() => {
    const node = cardRef.current;
    if (!node || visible) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: "120px" },
    );
    io.observe(node);
    return () => io.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    let live = true;
    loadCaptionFont(kinetic.font, document.fonts)
      .then(() => live && setFontTick((n) => n + 1))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [visible, kinetic.font]);

  useEffect(() => {
    if (!visible) return;
    const c = canvas.current;
    if (!c) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    c.width = Math.round(c.clientWidth * dpr);
    c.height = Math.round(c.clientHeight * dpr);
    const g = c.getContext("2d");
    if (!g) return;
    g.clearRect(0, 0, c.width, c.height);
    const r = new KineticRenderer(SAMPLE, { ...kinetic, on: true, style: id, chatMode, backdrop }, FRAME.w, FRAME.h, null, undefined, null, true);
    let live = true;
    // Some styles fetch their scene's code first.
    r.ready
      .catch(() => {})
      .then(() => {
        if (!live) return;
        const img = r.frame(1.22, { low: 0.5, mid: 0.65, high: 0.4 });
        if (img) g.drawImage(img.source, 0, 0, c.width, c.height);
      })
      .finally(() => r.destroy());
    return () => {
      live = false;
      c.width = 0;
      c.height = 0;
    };
  }, [visible, id, kinetic.palette, kinetic.font, chatMode, backdrop, fontTick]);

  return (
    <button
      ref={cardRef}
      type="button"
      role="radio"
      aria-checked={selected}
      className="group/card grid gap-1.5 border-0 bg-transparent p-0 text-left"
      onClick={onPick}
    >
      <span
        className={`relative block aspect-video cursor-pointer overflow-hidden rounded-ui transition-all duration-150 ease-[ease] group-hover/card:-translate-y-px ${
          selected
            ? "shadow-[0_0_0_2px_var(--cini),0_4px_12px_rgba(71,109,230,0.35),inset_0_0_0_1px_rgba(255,255,255,0.1)]"
            : "shadow-[inset_0_0_0_1px_rgba(255,255,255,0.08)] group-hover/card:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.25)]"
        }`}
      >
        {backdrop !== "stage" && (
          <span
            className="absolute inset-0"
            style={{ background: `center / cover no-repeat url(${still}), #0b0e13` }}
            aria-hidden
          />
        )}
        <canvas ref={canvas} className="absolute inset-0 size-full" aria-hidden />
        {selected && (
          <span
            className="absolute top-1.5 right-1.5 grid size-4.5 place-items-center rounded-full bg-cini text-white shadow-[0_1px_4px_rgba(0,0,0,0.4)]"
            aria-hidden
          >
            <IconCheck size={12} />
          </span>
        )}
      </span>
      <span className={`pl-0.5 text-[12px] font-[550] tracking-[-0.01em] ${selected ? "text-fg-strong" : "text-fg-2"}`}>
        {label}
      </span>
    </button>
  );
}

/** The kinetic stage's own choices: style, palette and font (the Sahne tab turns it on and picks its ground). */
export function KineticControls({
  kinetic,
  ground,
  onChange,
  disabled,
}: {
  kinetic: KineticSettings;
  /** The project's ground, behind the cards; without its still they show the palette's own. */
  ground?: GroundPreview;
  onChange: (k: KineticSettings) => void;
  disabled?: boolean;
}) {
  const userFonts = useUserFonts();
  const set = (patch: Partial<KineticSettings>) => onChange({ ...kinetic, ...patch });
  const styleInfo = kineticStyleById(kinetic.style);
  const backdrop = ground?.url ? backdropFor(kinetic, ground.ground) : "stage";
  const font = fontById(kinetic.font);

  useEffect(() => {
    const id = window.setTimeout(() => {
      for (const f of [...FONTS, ...userFonts.fonts]) void loadCaptionFont(f.id, document.fonts).catch(() => {});
    }, 300);
    return () => clearTimeout(id);
  }, [userFonts.fonts]);

  const fontOptions = [
    ...userFonts.fonts.map((f) => ({ value: f.id, label: f.label, group: T.kinetic.uploadedFonts })),
    ...FONTS.map((f) => ({ value: f.id, label: f.label, group: userFonts.fonts.length ? T.kinetic.builtInFonts : undefined })),
  ];

  return (
    <>
      <Section title={T.kinetic.style}>
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label={T.kinetic.styleLabel}>
          {KINETIC_STYLES.map((s) => (
            <KineticCard
              key={s.id}
              id={s.id}
              label={T.kineticStyles[s.id].label}
              selected={kinetic.style === s.id}
              kinetic={kinetic}
              chatMode={s.id === "sohbet" ? kinetic.chatMode : undefined}
              backdrop={backdrop}
              still={ground?.url ?? null}
              onPick={() => set({ style: s.id })}
            />
          ))}
        </div>
        <Hint>{T.kineticStyles[styleInfo.id].note}</Hint>
        {kinetic.style === "sohbet" && (
          <>
            <RowGroup>
              <RowLabel>{T.kinetic.chatMode}</RowLabel>
              <div className="grid min-w-0 flex-1 grid-cols-2 gap-1.5" role="radiogroup" aria-label={T.kinetic.chatModeLabel}>
                {(["blue", "alternate"] as KineticChatMode[]).map((m) => {
                  const active = (kinetic.chatMode ?? "blue") === m;
                  return (
                    <button
                      key={m}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={disabled}
                      onClick={() => set({ chatMode: m })}
                      className={`h-[30px] cursor-pointer truncate rounded-ui-sm border px-2 text-[12px] font-medium transition-colors disabled:opacity-45 ${
                        active
                          ? "border-cini bg-cini/15 text-fg-strong"
                          : "border-line bg-bg text-fg-2 hover:border-line-strong hover:text-fg"
                      }`}
                    >
                      {m === "blue" ? T.kinetic.chatBlue : T.kinetic.chatAlternate}
                    </button>
                  );
                })}
              </div>
            </RowGroup>
            <Hint>{T.kinetic.chatModeNote}</Hint>
          </>
        )}
      </Section>

      <Section title={T.kinetic.look}>
        <RowGroup>
          <RowLabel>{T.kinetic.palette}</RowLabel>
          <Select<KineticPaletteId>
            label={T.kinetic.paletteLabel}
            value={kinetic.palette}
            options={KINETIC_PALETTES.map((p) => ({ value: p.id, label: T.kineticPalettes[p.id] }))}
            onChange={(palette) => set({ palette })}
            disabled={disabled}
            render={(o) => {
              const p = kineticPaletteById(o.value);
              return (
                <span className={OPT}>
                  <span
                    className="grid h-[22px] w-[30px] flex-none place-items-center rounded-ui-sm border border-line text-[11px] font-bold"
                    style={{ background: p.bg, color: p.accent }}
                    aria-hidden
                  >
                    Aa
                  </span>
                  <span className={OPT_TITLE}>{o.label}</span>
                </span>
              );
            }}
          />
        </RowGroup>

        <RowGroup>
          <RowLabel>{T.kinetic.font}</RowLabel>
          <Select<FontId>
            label={T.kinetic.fontLabel}
            value={font.id}
            options={fontOptions}
            onChange={(f) => set({ font: f })}
            disabled={disabled}
            render={(o) => {
              const f = fontById(o.value);
              return (
                <span
                  className={OPT_TITLE}
                  style={{ fontFamily: captionStack(f.id), fontWeight: f.weight }}
                >
                  {f.label}
                </span>
              );
            }}
          />
        </RowGroup>
      </Section>
    </>
  );
}
