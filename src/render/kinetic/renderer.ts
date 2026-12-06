import { loudWords } from "../../captions/emphasis";
import type { CaptionImage } from "../../captions/renderer";
import type { Word } from "../../engine";
import { buildCues, type Cue } from "../../lib/cues";
import { TRANSCRIPT_LANG } from "../../lib/lang";
import type { AuraLevels } from "../aura";
import { drawSpeakerBadge, drawStageBackground, OutlineScratch, type SpeakerTurn, withAlpha } from "./drawUtils";
import { AramaScene } from "./scenes/arama";
import { BildirimScene } from "./scenes/bildirim";
import { BoardScene } from "./scenes/board";
import { CalarScene } from "./scenes/calar";
import type { CameraScene } from "./scenes/camera";
import { drawDarbeScene } from "./scenes/darbe";
import { KartScene } from "./scenes/kart";
import { acquireStage3D, drawKnotScene, loadStage3D, releaseStage3D } from "./scenes/knot";
import { drawMaskeScene } from "./scenes/maske";
import { NotlarScene } from "./scenes/notlar";
import type { PhysicsScene } from "./scenes/physics";
import { drawPosterScene } from "./scenes/poster";
import { SatirScene } from "./scenes/satir";
import { SesliScene } from "./scenes/sesli";
import { SohbetScene } from "./scenes/sohbet";
import { drawTunelScene } from "./scenes/tunel";
import { kineticPaletteById, type KineticSettings, VEIL } from "./types";

let nextKineticId = 1;

export class KineticRenderer {
  private readonly id = nextKineticId++;
  private canvas = new OffscreenCanvas(8, 8);
  private outline = new OutlineScratch();
  private loud: Set<Word>;
  private turns: SpeakerTurn[] = [];
  private destroyed = false;
  private holdsStage3D = false;

  // Only the active style's cues / scene state are built.
  private groups: Cue[] = [];
  private board: BoardScene | null = null;
  private physics: PhysicsScene | null = null;
  private camera: CameraScene | null = null;
  private satir: SatirScene | null = null;
  private sohbet: SohbetScene | null = null;
  private notlar: NotlarScene | null = null;
  private arama: AramaScene | null = null;
  private calar: CalarScene | null = null;
  private bildirim: BildirimScene | null = null;
  private sesli: SesliScene | null = null;
  private kart: KartScene | null = null;

  /**
   * Settles once the active style's code is here. "fizik" (matter-js), "kamera" and "dugum" (WebGL2 stage) are
   * fetched on first use; until then frame() draws the backdrop only (the knot's line for "dugum"). An export
   * awaits this so its first frame is complete; the preview just redraws when it settles.
   */
  readonly ready: Promise<void> = Promise.resolve();
  private loaded = true;

  constructor(
    private words: Word[],
    private k: KineticSettings,
    private W: number,
    private H: number,
    loudness: Float32Array | null = null,
    private lang: string = TRANSCRIPT_LANG,
    private speakers: string[] | null = null,
    /** Live preview skips heavy per-word ctx.filter Gaussian blurs so low-end GPUs stay smooth; exports render full quality. */
    private preview = false,
  ) {
    if (speakers && speakers.length > 1) {
      for (const w of words) {
        const last = this.turns.at(-1);
        if (w.speaker === undefined || w.speaker >= speakers.length) continue;
        if (last?.speaker === w.speaker) last.end = w.end;
        else this.turns.push({ start: w.start, end: w.end, speaker: w.speaker });
      }
    }
    this.loud = loudness ? loudWords(words, loudness) : new Set();

    const upright = W < H;
    switch (k.style) {
      case "dugum":
        this.groups = buildCues(words, {
          gap: 0.75,
          maxDuration: 4.5,
          maxChars: upright ? 20 : W === H ? 28 : 36,
          maxWords: upright ? 3 : 5,
        });
        acquireStage3D();
        this.holdsStage3D = true;
        this.ready = this.track(loadStage3D());
        break;
      case "pano":
        this.board = new BoardScene(words, W, H, lang);
        break;
      case "fizik":
        this.ready = this.track(
          import("./scenes/physics").then(({ PhysicsScene }) => {
            if (!this.destroyed) this.physics = new PhysicsScene(words, W, H, k.font, lang, loudness, this.loud);
          }),
        );
        break;
      case "kamera":
        this.ready = this.track(
          import("./scenes/camera").then(({ CameraScene }) => {
            if (!this.destroyed) this.camera = new CameraScene(words, W, H, k.font, lang, this.loud);
          }),
        );
        break;
      case "poster":
      case "maske":
        this.groups = buildCues(words, { gap: 0.55, maxDuration: 3.2, maxChars: 38, maxWords: 5 });
        break;
      case "satir":
        this.satir = new SatirScene(words, W, H, lang);
        break;
      case "sohbet":
        this.sohbet = new SohbetScene(words, W, H, lang, speakers, k.chatMode ?? "blue");
        break;
      case "notlar":
        this.notlar = new NotlarScene(words, W, H, lang, this.loud);
        break;
      case "arama":
        this.arama = new AramaScene(words, W, H, lang);
        break;
      case "calar":
        this.calar = new CalarScene(words, W, H, lang);
        break;
      case "bildirim":
        this.bildirim = new BildirimScene(words, W, H, lang, speakers);
        break;
      case "sesli":
        this.sesli = new SesliScene(words, W, H, lang, speakers, loudness);
        break;
      case "kart":
        this.kart = new KartScene(words, W, H, lang);
        break;
      case "tunel":
        this.groups = buildCues(words, { gap: 0.4, maxDuration: 1.6, maxChars: 18, maxWords: 1, minDuration: 0.38 });
        break;
      case "darbe":
      default:
        this.groups = buildCues(words, { gap: 0.4, maxDuration: 1.8, maxChars: 22, maxWords: 2, minDuration: 0.22 });
        break;
    }
    // The preview never awaits it; a failed fetch is reported by the page (see lib/staleBuild.ts).
    this.ready.catch(() => {});
  }

  private track(load: Promise<void>): Promise<void> {
    this.loaded = false;
    return load.then(() => {
      this.loaded = true;
    });
  }

  frame(t: number, levels: AuraLevels = { low: 0, mid: 0, high: 0 }): CaptionImage | null {
    if (this.destroyed || !this.words.length) return null;
    const { W, H, k } = this;
    if (this.canvas.width !== W) this.canvas.width = W;
    if (this.canvas.height !== H) this.canvas.height = H;
    const ctx = this.canvas.getContext("2d")!;
    ctx.clearRect(0, 0, W, H);

    const pal = kineticPaletteById(k.palette);
    const energy = (levels.low + levels.mid + levels.high) / 3;
    const punch = levels.punch ?? 0;

    const ownsStage =
      k.style === "sohbet" ||
      k.style === "notlar" ||
      k.style === "arama" ||
      k.style === "calar" ||
      k.style === "bildirim" ||
      k.style === "sesli" ||
      k.style === "kart";
    if (k.backdrop === "stage") {
      if (!ownsStage) drawStageBackground(ctx, W, H, pal, t, energy);
    } else if (k.backdrop === "video" || k.backdrop === "blur") {
      ctx.fillStyle = withAlpha(pal.bg, VEIL[k.backdrop]);
      ctx.fillRect(0, 0, W, H);
    }

    switch (k.style) {
      case "dugum":
        drawKnotScene(ctx, this.groups, W, H, pal, k.font, this.lang, this.loud, t, energy, punch);
        break;
      case "pano":
        this.board?.draw(ctx, pal, t, punch, k.font, k.backdrop, this.loud);
        break;
      case "fizik":
        this.physics?.draw(ctx, pal, t, energy, punch);
        break;
      case "kamera":
        this.camera?.draw(ctx, pal, t, energy, punch);
        break;
      case "poster":
        drawPosterScene(ctx, this.groups, W, H, pal, k.font, this.lang, this.loud, this.outline, t, energy, punch);
        break;
      case "maske":
        drawMaskeScene(ctx, this.groups, W, H, pal, k.font, this.lang, this.loud, t, punch);
        break;
      case "satir":
        this.satir?.draw(ctx, pal, k.font, k.backdrop, t, this.preview);
        break;
      case "sohbet":
        this.sohbet?.draw(ctx, pal, k.font, k.backdrop, t, energy);
        break;
      case "notlar":
        this.notlar?.draw(ctx, pal, k.font, k.backdrop, t);
        break;
      case "arama":
        this.arama?.draw(ctx, pal, k.font, k.backdrop, t);
        break;
      case "calar":
        this.calar?.draw(ctx, pal, k.font, k.backdrop, t, energy, punch, this.preview);
        break;
      case "bildirim":
        this.bildirim?.draw(ctx, pal, k.font, k.backdrop, t);
        break;
      case "sesli":
        this.sesli?.draw(ctx, pal, k.font, k.backdrop, t, energy, punch);
        break;
      case "kart":
        this.kart?.draw(ctx, pal, k.font, k.backdrop, t, energy, punch);
        break;
      case "tunel":
        drawTunelScene(ctx, this.groups, W, H, pal, k.font, this.lang, this.loud, this.outline, t, energy, this.preview);
        break;
      case "darbe":
      default:
        drawDarbeScene(ctx, this.groups, W, H, pal, k.font, this.lang, this.outline, t, energy, punch);
        break;
    }

    if (k.style !== "sohbet" && k.style !== "bildirim" && k.style !== "sesli") {
      drawSpeakerBadge(ctx, W, H, this.turns, this.speakers, k.font, this.lang, pal, t);
    }

    const tick = Math.floor(t * (this.preview ? 60 : 240));
    return {
      source: this.canvas,
      key: `kin|${this.id}|${k.style}|${k.chatMode ?? ""}|${this.loaded ? 1 : 0}|${k.palette}|${k.backdrop}|${W}x${H}|${tick}`,
      x: 0,
      y: 0,
      w: W,
      h: H,
      scale: 1,
      panel: null,
      frameW: W,
      frameH: H,
    };
  }

  /** Releases canvas backing stores, scratch layers, cached layouts, and 3D stage ref. */
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.canvas.width = 0;
    this.canvas.height = 0;
    this.outline.destroy();
    this.board?.destroy();
    this.physics?.destroy();
    this.camera?.destroy();
    this.satir?.destroy();
    this.sohbet?.destroy();
    this.notlar?.destroy();
    this.arama?.destroy();
    this.calar?.destroy();
    this.bildirim?.destroy();
    this.sesli?.destroy();
    this.kart?.destroy();
    this.board = null;
    this.physics = null;
    this.camera = null;
    this.satir = null;
    this.sohbet = null;
    this.notlar = null;
    this.arama = null;
    this.calar = null;
    this.bildirim = null;
    this.sesli = null;
    this.kart = null;
    this.groups = [];
    if (this.holdsStage3D) {
      this.holdsStage3D = false;
      releaseStage3D();
    }
  }
}
