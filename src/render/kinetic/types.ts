import type { FontId } from "../../captions/fonts";

export type KineticStyleId =
  | "dugum"
  | "pano"
  | "fizik"
  | "kamera"
  | "poster"
  | "darbe"
  | "maske"
  | "tunel"
  | "satir";
export type KineticPaletteId = "gece" | "neon" | "krem" | "mercan" | "firuze";

/**
 * What the kinetic stage is drawn over: "stage" the palette's own ground; "aura" the WebGPU aura;
 * "video" the picture under a veil of the palette's ground; "blur" the picture blurred by the
 * compositor, under a lighter veil. Settings keep "stage" or "aura"; the picture is the project's (`backdropFor`).
 */
export type KineticBackdrop = "stage" | "aura" | "video" | "blur";

export interface KineticSettings {
  /** When on, replaces subtitles with the full-screen kinetic stage. */
  on: boolean;
  style: KineticStyleId;
  palette: KineticPaletteId;
  font: FontId;
  backdrop: KineticBackdrop;
}

/**
 * What the stage goes over: the video's picture when it is shown (as it is, or blurred), else the
 * chosen ground (the aura or the palette's own). `picture` is null without one, or with it left out.
 */
export function backdropFor(k: KineticSettings, picture: "video" | "blur" | null): KineticBackdrop {
  return picture ?? (k.backdrop === "stage" ? "stage" : "aura");
}

/** How much of the palette's ground lies over the picture, so the words read on any footage. */
export const VEIL = { video: 0.42, blur: 0.22 } as const;

export const DEFAULT_KINETIC: KineticSettings = {
  on: false,
  style: "dugum",
  palette: "gece",
  font: "montserrat",
  backdrop: "stage",
};

export interface KineticStyleInfo {
  id: KineticStyleId;
  label: string;
  note: string;
}

export const KINETIC_STYLES: KineticStyleInfo[] = [
  {
    id: "dugum",
    label: "3D Düğüm",
    note: "Söylenen satır, kendi etrafında dönen üç yüzlü bir 3D düğümün üzerinde akar; odak düğüm boyunca gezinir. Satırın kendisi önde, net ve okunur durur.",
  },
  {
    id: "pano",
    label: "Pano",
    note: "Havalimanı kalkış panosu: her satır konuşmadan hemen önce tık tık dönerek yerine oturur ve okunurken durur; söylenen kelime yanar, üstte saat akar.",
  },
  {
    id: "fizik",
    label: "Fizik (Matter.js)",
    note: "Gerçek 2D fizik motoru: söylenen her kelime sahneye düşer, alttaki kelimelere çarpar, devrilir ve üst üste yığılır.",
  },
  {
    id: "kamera",
    label: "2D Kamera",
    note: "Her cümle iki yana yaslı bir blok olur; yeni kelime öncekileri iter, küçük kelimeler yan durur. Cümle bitince kamera geri çekilir, dönerek sıradakine geçer.",
  },
  {
    id: "poster",
    label: "Poster",
    note: "Tam ekran editoryal sahne: arkada dev hayalet tipografi, ortada farklı ölçeklerde üst üste dizilen poster bloğu.",
  },
  {
    id: "darbe",
    label: "Darbe",
    note: "Sesin enerjisiyle büyüyen tam ekran kelimeler; dolu, kontur ve ters renkli vurgu şeritleri arasında geçiş yapar.",
  },
  {
    id: "maske",
    label: "Maske",
    note: "Editoryal giriş: her kelimenin harfleri görünmez bir çizginin arkasından sırayla yükselir, söylenen kelimenin altını bir çizgi doldurur.",
  },
  {
    id: "tunel",
    label: "Tünel",
    note: "Kelimeler uzaktan gelir, söylenirken ekranda durur, sonraki kelimeyle birlikte kameranın içinden geçip gider.",
  },
  {
    id: "satir",
    label: "Satır akışı",
    note: "Şarkı sözü ekranı gibi: bütün satırlar alt alta akar, söylenen satır parlak ve net, ötekiler sönük ve uzaklaştıkça hafif bulanık.",
  },
];

export interface KineticPalette {
  id: KineticPaletteId;
  label: string;
  bg: string;
  bgGlow: string;
  text: string;
  accent: string;
  muted: string;
}

export const KINETIC_PALETTES: KineticPalette[] = [
  {
    id: "gece",
    label: "Gece & Altın",
    bg: "#090b10",
    bgGlow: "#1c2541",
    text: "#f8fafc",
    accent: "#ffd60a",
    muted: "rgba(248, 250, 252, 0.22)",
  },
  {
    id: "neon",
    label: "Siyah & Neon",
    bg: "#070908",
    bgGlow: "#132a1a",
    text: "#ffffff",
    accent: "#a3ff12",
    muted: "rgba(255, 255, 255, 0.2)",
  },
  {
    id: "krem",
    label: "Krem & Mürekkep",
    bg: "#f4efe6",
    bgGlow: "#e5dccb",
    text: "#141413",
    accent: "#e03e2d",
    muted: "rgba(20, 20, 19, 0.18)",
  },
  {
    id: "mercan",
    label: "Mercan & Beyaz",
    bg: "#12090c",
    bgGlow: "#38141c",
    text: "#fff5f5",
    accent: "#ff5a5f",
    muted: "rgba(255, 245, 245, 0.22)",
  },
  {
    id: "firuze",
    label: "Çini & Firuze",
    bg: "#071018",
    bgGlow: "#12324a",
    text: "#f0f9ff",
    accent: "#36c2b4",
    muted: "rgba(240, 249, 255, 0.22)",
  },
];

export const kineticPaletteById = (id: KineticPaletteId): KineticPalette =>
  KINETIC_PALETTES.find((p) => p.id === id) ?? KINETIC_PALETTES[0];

export const kineticStyleById = (id: KineticStyleId): KineticStyleInfo =>
  KINETIC_STYLES.find((s) => s.id === id) ?? KINETIC_STYLES[0];
