// The user's photo framed rather than over the whole frame: the whole picture, with rounded corners,
// in the upper part of the frame, and around it a ground of one colour (the picture's own, darkened,
// or one the user picks) or the picture itself blurred. The captions then go below the picture, on
// that ground, where every photo's colours leave them readable.

/** What is around a framed photo. */
export type PhotoBackdrop = "tint" | "solid" | "blur";

export interface PhotoLayout {
  backdrop: PhotoBackdrop;
  /** The ground for "solid" (#rrggbb). */
  color: string;
  /** Bottom caption margin as a fraction of frame height; shifts the framed photo up to leave room below it. */
  bottomMargin?: number;
  /** Max photo box size as a share of the frame's shorter side (0.3..0.95). */
  size?: number;
}

export const PHOTO_BACKDROPS: { value: PhotoBackdrop; label: string; note: string }[] = [
  { value: "tint", label: "Renginden", note: "Zemin, görselin baskın renginin koyusu." },
  { value: "solid", label: "Tek renk", note: "Zemin, seçtiğin renk." },
  { value: "blur", label: "Bulanık", note: "Zemin, görselin kendisi bulanık ve koyu." },
];

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type Source = ImageBitmap | VideoFrame | HTMLVideoElement | HTMLImageElement;

const sizeOf = (image: Source) => ({
  w: "videoWidth" in image ? image.videoWidth : "displayWidth" in image ? image.displayWidth : image.width,
  h: "videoHeight" in image ? image.videoHeight : "displayHeight" in image ? image.displayHeight : image.height,
});

/**
 * Where the picture goes on a W×H frame, in pixels: as large as it fits above the captions (which sit
 * at the bottom, see renderer.ts), centred across, centred down in the room above them.
 */
export function photoRect(W: number, H: number, iw: number, ih: number, bottomMargin?: number, size?: number) {
  const upright = H > W;
  const side = Math.min(W, H) * (upright ? 0.12 : 0.06);
  const top = H * (upright ? 0.11 : 0.06);
  // Captions at the bottom end 16% (upright) or 8% above the bottom edge; two lines take about 14%.
  const captionGap = upright ? 0.18 : 0.22;
  const rawBottom = bottomMargin !== undefined ? H * (1 - bottomMargin - captionGap) : H * (upright ? 0.66 : 0.7);
  const bottom = Math.max(top + H * 0.18, rawBottom);
  const maxW = size !== undefined ? Math.min(W - side * 2, Math.min(W, H) * size) : W - side * 2;
  const maxH = size !== undefined ? Math.min(bottom - top, Math.min(W, H) * size) : bottom - top;
  const s = Math.min(maxW / iw, maxH / ih);
  const w = iw * s;
  const h = ih * s;
  return { x: (W - w) / 2, y: top + (bottom - top - h) / 2, w, h };
}

const tints = new WeakMap<object, string>();

/** Hue bins the picture's pixels are counted in, and the one for greys. */
const BINS = 12;

/**
 * The picture's main colour, dark enough for white text. Pixels are counted by hue, the saturated
 * ones more; the colour is the average of the pixels in the fullest bin (averaging all of them would
 * turn a blue sky with a red coat into mud). A mostly grey picture gets its own grey.
 */
export function tintOf(image: Source): string {
  const hit = tints.get(image);
  if (hit) return hit;
  const n = 32;
  const c = new OffscreenCanvas(n, n);
  const g = c.getContext("2d", { willReadFrequently: true });
  let out = "#14181f";
  try {
    if (g) {
      g.drawImage(image, 0, 0, n, n);
      const d = g.getImageData(0, 0, n, n).data;
      const bins = Array.from({ length: BINS + 1 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
      for (let i = 0; i < d.length; i += 4) {
        const alpha = d[i + 3];
        if (alpha < 16) continue;
        const [r, gr, b] = [d[i], d[i + 1], d[i + 2]];
        const max = Math.max(r, gr, b);
        const min = Math.min(r, gr, b);
        const sat = max ? (max - min) / max : 0;
        let k = BINS;
        if (sat > 0.15 && max > 40) {
          const h = hueOf(r, gr, b);
          k = Math.floor(h / (360 / BINS)) % BINS;
        }
        const wt = (k === BINS ? 0.35 : 0.35 + sat) * (alpha / 255);
        const bin = bins[k];
        bin.w += wt;
        bin.r += r * wt;
        bin.g += gr * wt;
        bin.b += b * wt;
      }
      const top = bins.reduce((a, b) => (b.w > a.w ? b : a));
      if (top.w > 0) out = darken(top.r / top.w, top.g / top.w, top.b / top.w);
    }
  } finally {
    c.width = 0;
    c.height = 0;
  }
  tints.set(image, out);
  return out;
}

function hueOf(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (!d) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

/** The colour at about 22% lightness, its hue kept and its saturation eased. */
function darken(r: number, g: number, b: number): string {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const l = (max + min) / 2;
  const d = max - min;
  const h = hueOf(r, g, b);
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  return `hsl(${Math.round(h)} ${Math.round(Math.min(s, 0.55) * 100)}% 22%)`;
}

/** The image over the whole W×H frame, its overflow cut off evenly on both sides. */
export function drawCover(g: Ctx2D, image: Source, W: number, H: number) {
  const { w: iw, h: ih } = sizeOf(image);
  const s = Math.max(W / iw, H / ih);
  const w = iw * s;
  const h = ih * s;
  g.imageSmoothingQuality = "high";
  g.drawImage(image, (W - w) / 2, (H - h) / 2, w, h);
}

/** The photo framed on its ground, over the whole W×H canvas. */
export function drawFramedPhoto(g: Ctx2D, image: Source, W: number, H: number, layout: PhotoLayout) {
  const { w: iw, h: ih } = sizeOf(image);
  if (!iw || !ih) return;
  g.save();
  if (layout.backdrop === "blur" && "filter" in g) {
    g.filter = `blur(${Math.round(Math.min(W, H) * 0.05)}px) brightness(0.55)`;
    // Drawn a little larger, so the blur does not fade out at the edges.
    const m = Math.min(W, H) * 0.1;
    g.translate(-m, -m);
    drawCover(g, image, W + m * 2, H + m * 2);
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.filter = "none";
  } else {
    g.fillStyle = layout.backdrop === "solid" ? layout.color : tintOf(image);
    g.fillRect(0, 0, W, H);
  }
  const r = photoRect(W, H, iw, ih, layout.bottomMargin, layout.size);
  const radius = Math.min(W, H) * 0.02;
  g.shadowColor = "rgba(0, 0, 0, 0.45)";
  g.shadowBlur = Math.min(W, H) * 0.04;
  g.shadowOffsetY = Math.min(W, H) * 0.01;
  g.beginPath();
  g.roundRect(r.x, r.y, r.w, r.h, radius);
  g.fillStyle = "#000";
  g.fill();
  g.shadowColor = "transparent";
  g.clip();
  g.imageSmoothingQuality = "high";
  g.drawImage(image, r.x, r.y, r.w, r.h);
  g.restore();
}
