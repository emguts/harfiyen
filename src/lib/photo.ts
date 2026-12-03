// The user's background media (photo or looping muted video): kept in this
// browser (IndexedDB) and shared by every project, drawn over the whole frame
// in place of the aura. Whether a project uses it, and blurred or not, is part
// of the caption settings.

import { useSyncExternalStore } from "react";
import { deleteAsset, getAsset, saveAsset, stripExt } from "./projectStore";

export interface UserPhoto {
  kind: "image" | "video";
  name: string;
  /** Object URL for the media file itself. */
  url: string;
  /** Object URL for the small thumbnail in the Sahne panel. */
  thumbUrl: string;
  /** Rasterised still (the image itself, or a frame from the video for style cards). */
  bitmap: ImageBitmap;
  /** The video file when `kind === "video"`; null for a still image. */
  video: Blob | null;
}

const RASTER = 3840;
/** Video still bitmaps are only used for preview stills/style cards; cap to 1080p to save ~25 MB/video. */
const VIDEO_RASTER = 1920;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_VIDEO_BYTES = 250 * 1024 * 1024;

let state: { photo: UserPhoto | null; ready: boolean } = { photo: null, ready: false };
/** Incremented on every set/remove so an earlier startup read or slower set never overwrites newer state. */
let gen = 0;
const subscribers = new Set<() => void>();

function disposePhoto(p: UserPhoto) {
  URL.revokeObjectURL(p.url);
  if (p.thumbUrl !== p.url) URL.revokeObjectURL(p.thumbUrl);
  try {
    p.bitmap.close();
  } catch {
    /* already closed */
  }
}

function publish(photo: UserPhoto | null) {
  const old = state.photo;
  if (old && old !== photo) {
    URL.revokeObjectURL(old.url);
    if (old.thumbUrl !== old.url) URL.revokeObjectURL(old.thumbUrl);
    // Defer closing until after the next paint frames so an in-flight draw finishes cleanly.
    const closeOld = () => {
      try {
        old.bitmap.close();
      } catch {
        /* already closed */
      }
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(closeOld));
    } else {
      setTimeout(closeOld, 100);
    }
  }
  state = { photo, ready: true };
  for (const f of subscribers) f();
}

function subscribe(f: () => void) {
  subscribers.add(f);
  return () => void subscribers.delete(f);
}

const isVideoBlob = (blob: Blob, name: string) =>
  blob.type.startsWith("video/") ||
  (!blob.type.startsWith("image/") && /\.(mp4|webm|mov|m4v|mkv)$/i.test(name));

async function decodeImage(name: string, blob: Blob): Promise<UserPhoto> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = img.naturalWidth || 512;
    const h = img.naturalHeight || 512;
    const svg = blob.type === "image/svg+xml";
    const scale = svg ? RASTER / Math.max(w, h) : Math.min(1, RASTER / Math.max(w, h));
    const bitmap = await createImageBitmap(img, {
      resizeWidth: Math.max(1, Math.round(w * scale)),
      resizeHeight: Math.max(1, Math.round(h * scale)),
      resizeQuality: "high",
    });
    return { kind: "image", name, url, thumbUrl: url, bitmap, video: null };
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}

async function decodeVideo(name: string, blob: Blob): Promise<UserPhoto> {
  const url = URL.createObjectURL(blob);
  const v = document.createElement("video");
  v.muted = true;
  v.playsInline = true;
  v.preload = "auto";
  v.src = url;
  let bitmap: ImageBitmap | null = null;
  let thumbCanvas: OffscreenCanvas | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      v.onloadeddata = () => resolve();
      v.onerror = () => reject(new Error("unreadable"));
      v.load();
    });
    const w = v.videoWidth;
    const h = v.videoHeight;
    if (!w || !h) throw new Error("unreadable");
    // Step slightly past 0:00 when possible so fade-in videos have a visible still frame.
    if (Number.isFinite(v.duration) && v.duration > 0.15) {
      v.currentTime = Math.min(0.5, v.duration * 0.1);
      await new Promise<void>((resolve) => {
        v.onseeked = () => resolve();
        v.onerror = () => resolve();
      });
    }
    const scale = Math.min(1, VIDEO_RASTER / Math.max(w, h));
    bitmap = await createImageBitmap(v, {
      resizeWidth: Math.max(1, Math.round(w * scale)),
      resizeHeight: Math.max(1, Math.round(h * scale)),
      resizeQuality: "high",
    });
    const tScale = Math.min(1, 320 / Math.max(w, h));
    thumbCanvas = new OffscreenCanvas(Math.max(1, Math.round(w * tScale)), Math.max(1, Math.round(h * tScale)));
    thumbCanvas.getContext("2d")!.drawImage(bitmap, 0, 0, thumbCanvas.width, thumbCanvas.height);
    const thumbBlob = await thumbCanvas.convertToBlob({ type: "image/jpeg", quality: 0.82 });
    const thumbUrl = URL.createObjectURL(thumbBlob);
    return { kind: "video", name, url, thumbUrl, bitmap, video: blob };
  } catch (e) {
    bitmap?.close();
    URL.revokeObjectURL(url);
    throw e;
  } finally {
    if (thumbCanvas) {
      thumbCanvas.width = 0;
      thumbCanvas.height = 0;
    }
    v.removeAttribute("src");
    v.load();
  }
}

async function toMedia(name: string, blob: Blob): Promise<UserPhoto> {
  if (isVideoBlob(blob, name)) return decodeVideo(name, blob);
  return decodeImage(name, blob);
}

const initGen = gen;
getAsset("photo")
  .then(async (l) => {
    if (initGen !== gen) return;
    const media = l ? await toMedia(l.name, l.blob) : null;
    if (initGen !== gen) {
      if (media) disposePhoto(media);
      return;
    }
    publish(media);
  })
  .catch(() => {
    if (initGen === gen) publish(null);
  });

/** The background photo or video, null when there is none; `ready` once storage has been read. */
export const usePhoto = () => useSyncExternalStore(subscribe, () => state);

export async function setPhotoFile(file: File): Promise<void> {
  const video = isVideoBlob(file, file.name);
  if (video && file.size > MAX_VIDEO_BYTES) throw new Error("Video çok büyük (250 MB üstü).");
  if (!video && file.size > MAX_IMAGE_BYTES) throw new Error("Fotoğraf çok büyük (25 MB üstü).");
  const myGen = ++gen;
  let media: UserPhoto;
  try {
    media = await toMedia(stripExt(file.name), file);
  } catch {
    throw new Error(
      video
        ? "Bu dosya video olarak açılamadı (MP4, WebM ya da MOV olmalı ve görüntü içermeli)."
        : "Bu dosya resim olarak açılamadı (JPEG, PNG, WebP ya da SVG olmalı).",
    );
  }
  if (myGen !== gen) {
    disposePhoto(media);
    return;
  }
  try {
    await saveAsset("photo", { name: media.name, blob: file });
  } catch (e) {
    disposePhoto(media);
    throw e;
  }
  if (myGen !== gen) {
    disposePhoto(media);
    return;
  }
  publish(media);
}

export async function removePhoto(): Promise<void> {
  const myGen = ++gen;
  await deleteAsset("photo");
  if (myGen === gen) publish(null);
}
