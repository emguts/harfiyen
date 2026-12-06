import type { CaptionImage } from "../../captions/renderer";
import { W } from "../../i18n/worker";
import type { Placement, Rect } from "../../lib/crop";
import { AURA_SHADER, AURA_UNIFORM_BYTES, auraUniforms } from "../aura";
import { GlassBlur } from "../glass";
import { logoRect, type LogoLayer } from "../logoLayer";
import { drawCover, drawFramedPhoto, type PhotoLayout } from "../photoLayout";
import { type AnyCanvas, type Compositor, isAura, isPhoto, type Picture, pictureReady } from "./types";

const SHADER = /* wgsl */ `
struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

// Full-screen triangle.
@vertex fn vs_video(@builtin(vertex_index) i: u32) -> VsOut {
  var p = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  var o: VsOut;
  o.pos = vec4f(p[i], 0, 1);
  o.uv = vec2f((p[i].x + 1) * 0.5, (1 - p[i].y) * 0.5);
  return o;
}

@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var video: texture_external;
// The part of the picture shown: (x, y, width, height) in texture coordinates.
// src (x, y, width, height) of the picture, in texture coordinates, is drawn
// into dst of the frame; the frame outside dst is left as it was.
struct Place { src: vec4f, dst: vec4f };
@group(0) @binding(4) var<uniform> place: Place;

@fragment fn fs_video(in: VsOut) -> @location(0) vec4f {
  let t = (in.uv - place.dst.xy) / place.dst.zw;
  let c = textureSampleBaseClampToEdge(video, samp, place.src.xy + clamp(t, vec2f(0), vec2f(1)) * place.src.zw);
  if (any(t < vec2f(0)) || any(t > vec2f(1))) {
    discard;
  }
  return vec4f(c.rgb, 1);
}

// An image quad (the caption, the logo); rect = (x0, y0, x1, y1) in clip space, alpha.x its opacity.
struct Quad { rect: vec4f, alpha: vec4f };
@group(0) @binding(2) var<uniform> quad: Quad;
@group(0) @binding(3) var overlay: texture_2d<f32>;

@vertex fn vs_overlay(@builtin(vertex_index) i: u32) -> VsOut {
  var c = array<vec2f, 6>(vec2f(0, 0), vec2f(1, 0), vec2f(0, 1), vec2f(0, 1), vec2f(1, 0), vec2f(1, 1));
  let t = c[i];
  let rect = quad.rect;
  var o: VsOut;
  o.pos = vec4f(mix(rect.x, rect.z, t.x), mix(rect.y, rect.w, t.y), 0, 1);
  o.uv = vec2f(t.x, 1 - t.y);
  return o;
}

@fragment fn fs_overlay(in: VsOut) -> @location(0) vec4f {
  return textureSample(overlay, samp, in.uv) * quad.alpha.x; // premultiplied alpha
}
`;

let devicePromise: Promise<GPUDevice> | null = null;
const lostDevices = new WeakSet<GPUDevice>();

/** One device per JS context, shared by all compositors in it. */
export function getDevice(): Promise<GPUDevice> {
  devicePromise ??= (async () => {
    if (!navigator.gpu) throw new Error(W.noWebGpu);
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error(W.noGpuForWebGpu);
    const device = await adapter.requestDevice();
    device.lost.then(() => {
      lostDevices.add(device);
      devicePromise = null;
    });
    return device;
  })().catch((e) => {
    devicePromise = null;
    throw e;
  });
  return devicePromise;
}

/** Whether WebGPU works in this context (the export worker gets the same answer). */
export const hasGpu = (): Promise<boolean> =>
  getDevice().then(
    () => true,
    () => false,
  );

export class GpuCompositor implements Compositor {
  readonly kind = "webgpu" as const;
  private ctx: GPUCanvasContext;
  private format: GPUTextureFormat;
  private destroyed = false;
  private glass: GlassBlur | null = null;
  /** Where the caption sits now: clip-space rect and size in canvas pixels. */
  private placed = { rect: new Float32Array(4), w: 0, h: 0 };
  private videoPipeline: GPURenderPipeline;
  private overlayPipeline: GPURenderPipeline;
  private sampler: GPUSampler;
  private rectBuffer: GPUBuffer;
  private placeBuffer: GPUBuffer;
  /** The backdrop's placement: the cover part of the picture over the whole frame. */
  private coverBuffer: GPUBuffer;
  private backdrop: Placement["backdrop"] = null;
  private blur = false;
  private overlay: { key: string; texture: GPUTexture; bind: GPUBindGroup } | null = null;
  private logo: { layer: LogoLayer; texture: GPUTexture; bind: GPUBindGroup } | null = null;
  private logoBuffer: GPUBuffer;
  /**
   * The photo as it covers this canvas, drawn at its size on a 2D canvas (which scales it down
   * smoothly, the GPU sampler would not) and uploaded once for each image and size.
   */
  private photo: { image: ImageBitmap; key: string; w: number; h: number; texture: GPUTexture; bind: GPUBindGroup } | null = null;
  private photoBuffer: GPUBuffer;
  private photoPlaceBuffer: GPUBuffer;
  /** Reusable uniform upload scratch arrays to avoid per-frame GC allocations. */
  private placeScratch = new Float32Array(8);
  private rectScratch = new Float32Array(4);
  private logoScratch = new Float32Array(8);
  private photoPlaceScratch = new Float32Array(8);
  private auraPipeline: GPURenderPipeline;
  private auraBuffer: GPUBuffer;
  private auraBind: GPUBindGroup;

  constructor(
    private device: GPUDevice,
    readonly canvas: AnyCanvas,
  ) {
    const ctx = canvas.getContext("webgpu") as GPUCanvasContext | null;
    if (!ctx) throw new Error("WebGPU canvas bağlamı alınamadı.");
    this.ctx = ctx;
    const format = (this.format = navigator.gpu.getPreferredCanvasFormat());
    // Sampled too: the glass blurs the frame drawn so far.
    this.ctx.configure({
      device,
      format,
      alphaMode: "opaque",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });

    const module = device.createShaderModule({ code: SHADER });
    this.videoPipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: { module, entryPoint: "vs_video" },
      fragment: { module, entryPoint: "fs_video", targets: [{ format }] },
    });
    this.overlayPipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: { module, entryPoint: "vs_overlay" },
      fragment: {
        module,
        entryPoint: "fs_overlay",
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
              alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
            },
          },
        ],
      },
    });
    this.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
    this.rectBuffer = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.rectBuffer, 16, new Float32Array([1, 0, 0, 0]));
    this.logoBuffer = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.photoBuffer = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.photoBuffer, 0, new Float32Array([-1, -1, 1, 1, 1, 0, 0, 0]));
    this.photoPlaceBuffer = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.placeBuffer = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.coverBuffer = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.setPlacement(null);

    const auraModule = device.createShaderModule({ code: AURA_SHADER });
    this.auraPipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: { module: auraModule, entryPoint: "vs_aura" },
      fragment: { module: auraModule, entryPoint: "fs_aura", targets: [{ format }] },
    });
    this.auraBuffer = device.createBuffer({ size: AURA_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.auraBind = device.createBindGroup({
      layout: this.auraPipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: this.auraBuffer } }],
    });
  }

  resize(width: number, height: number) {
    if (this.destroyed) return;
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
  }

  setPlacement(p: Placement | null) {
    if (this.destroyed || lostDevices.has(this.device)) return;
    const whole: Rect = { x: 0, y: 0, w: 1, h: 1 };
    const writeRects = (buf: GPUBuffer, src: Rect, dst: Rect) => {
      const a = this.placeScratch;
      a[0] = src.x;
      a[1] = src.y;
      a[2] = src.w;
      a[3] = src.h;
      a[4] = dst.x;
      a[5] = dst.y;
      a[6] = dst.w;
      a[7] = dst.h;
      this.device.queue.writeBuffer(buf, 0, a);
    };
    writeRects(this.placeBuffer, p?.src ?? whole, p?.dst ?? whole);
    writeRects(this.coverBuffer, p?.cover ?? whole, whole);
    this.backdrop = p?.backdrop ?? null;
  }

  setBlur(on: boolean) {
    this.blur = on;
  }

  setLogo(layer: LogoLayer | null) {
    if (this.destroyed) return;
    if (!layer) {
      this.logo?.texture.destroy();
      this.logo = null;
      return;
    }
    if (lostDevices.has(this.device)) return;
    if (this.logo?.layer.image !== layer.image) {
      this.logo?.texture.destroy();
      const { width, height } = layer.image;
      const texture = this.device.createTexture({
        size: [width, height],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this.device.queue.copyExternalImageToTexture({ source: layer.image }, { texture, premultipliedAlpha: true }, [
        width,
        height,
      ]);
      const bind = this.device.createBindGroup({
        layout: this.overlayPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.sampler },
          { binding: 2, resource: { buffer: this.logoBuffer } },
          { binding: 3, resource: texture.createView() },
        ],
      });
      this.logo = { layer, texture, bind };
    } else this.logo.layer = layer;
  }

  /** The photo's bind group, covering this canvas. */
  private photoBind(image: ImageBitmap, layout: PhotoLayout | null): GPUBindGroup {
    const { width: W, height: H } = this.canvas;
    const p = this.photo;
    const key = layout ? `${layout.backdrop}${layout.color}${layout.bottomMargin ?? ""}${layout.size ?? ""}` : "";
    if (p && p.image === image && p.key === key && p.w === W && p.h === H) return p.bind;
    p?.texture.destroy();
    const sized = new OffscreenCanvas(W, H);
    try {
      const sctx = sized.getContext("2d")!;
      if (layout) drawFramedPhoto(sctx, image, W, H, layout);
      else drawCover(sctx, image, W, H);
      const texture = this.device.createTexture({
        size: [W, H],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this.device.queue.copyExternalImageToTexture({ source: sized }, { texture, premultipliedAlpha: true }, [W, H]);
      const bind = this.device.createBindGroup({
        layout: this.overlayPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.sampler },
          { binding: 2, resource: { buffer: this.photoBuffer } },
          { binding: 3, resource: texture.createView() },
        ],
      });
      this.photo = { image, key, w: W, h: H, texture, bind };
      return bind;
    } finally {
      sized.width = 0;
      sized.height = 0;
    }
  }

  /** The logo's quad on this canvas: clip-space rect and opacity. */
  private logoQuad(layer: LogoLayer) {
    const { width: W, height: H } = this.canvas;
    const r = logoRect(W, H, layer.image, layer.corner, layer.size);
    const a = this.logoScratch;
    a[0] = (r.x / W) * 2 - 1;
    a[1] = 1 - ((r.y + r.h) / H) * 2;
    a[2] = ((r.x + r.w) / W) * 2 - 1;
    a[3] = 1 - (r.y / H) * 2;
    a[4] = layer.opacity;
    a[5] = 0;
    a[6] = 0;
    a[7] = 0;
    return a;
  }

  render(picture: Picture, caption: CaptionImage | null) {
    if (this.destroyed || lostDevices.has(this.device)) return;
    if (this.canvas.width <= 0 || this.canvas.height <= 0) return;
    const d = this.device;
    const overlayBind = caption ? this.prepareOverlay(caption) : null;
    const glass = caption?.panel ? (this.glass ??= new GlassBlur(d, this.format)) : null;
    const view = this.ctx.getCurrentTexture().createView();
    const enc = d.createCommandEncoder();
    let pass = enc.beginRenderPass({
      colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 1] }],
    });
    let drawn = false;
    if (isAura(picture)) {
      d.queue.writeBuffer(this.auraBuffer, 0, auraUniforms(picture, this.canvas.width, this.canvas.height));
      pass.setPipeline(this.auraPipeline);
      pass.setBindGroup(0, this.auraBind);
      pass.draw(3);
    } else if (isPhoto(picture)) {
      let external: GPUExternalTexture | null = null;
      const vid = !picture.layout && picture.video && pictureReady(picture.video) ? picture.video : null;
      if (vid) {
        try {
          external = d.importExternalTexture({ source: vid });
        } catch {
          external = null;
        }
      }
      if (external && vid) {
        const vw = "videoWidth" in vid ? vid.videoWidth : vid.displayWidth;
        const vh = "videoHeight" in vid ? vid.videoHeight : vid.displayHeight;
        const ratio = this.canvas.width / this.canvas.height;
        const vRatio = vw / Math.max(1, vh);
        const wider = vRatio > ratio;
        const sw = wider ? ratio / vRatio : 1;
        const sh = wider ? 1 : vRatio / ratio;
        const sx = wider ? (1 - sw) / 2 : 0;
        const sy = wider ? 0 : (1 - sh) / 2;
        const pp = this.photoPlaceScratch;
        pp[0] = sx;
        pp[1] = sy;
        pp[2] = sw;
        pp[3] = sh;
        pp[4] = 0;
        pp[5] = 0;
        pp[6] = 1;
        pp[7] = 1;
        d.queue.writeBuffer(this.photoPlaceBuffer, 0, pp);
        const bind = d.createBindGroup({
          layout: this.videoPipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: this.sampler },
            { binding: 1, resource: external },
            { binding: 4, resource: { buffer: this.photoPlaceBuffer } },
          ],
        });
        pass.setPipeline(this.videoPipeline);
        pass.setBindGroup(0, bind);
        pass.draw(3);
      } else {
        pass.setPipeline(this.overlayPipeline);
        pass.setBindGroup(0, this.photoBind(picture.image, picture.layout ?? null));
        pass.draw(6);
      }
      drawn = true;
    } else if (pictureReady(picture)) {
      let external: GPUExternalTexture | null = null;
      try {
        external = d.importExternalTexture({ source: picture });
      } catch {
        external = null;
      }
      if (external) {
        const bind = (buffer: GPUBuffer) =>
          d.createBindGroup({
            layout: this.videoPipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: this.sampler },
              { binding: 1, resource: external },
              { binding: 4, resource: { buffer } },
            ],
          });
        pass.setPipeline(this.videoPipeline);
        if (this.backdrop === "blur") {
          pass.setBindGroup(0, bind(this.coverBuffer));
          pass.draw(3);
          pass.end();
          (this.glass ??= new GlassBlur(d, this.format)).backdrop(enc, view, this.canvas.width, this.canvas.height);
          pass = enc.beginRenderPass({ colorAttachments: [{ view, loadOp: "load", storeOp: "store" }] });
          pass.setPipeline(this.videoPipeline);
        }
        pass.setBindGroup(0, bind(this.placeBuffer));
        pass.draw(3);
        drawn = true;
      }
    }
    if (drawn && this.blur) {
      pass.end();
      (this.glass ??= new GlassBlur(d, this.format)).backdrop(enc, view, this.canvas.width, this.canvas.height);
      pass = enc.beginRenderPass({ colorAttachments: [{ view, loadOp: "load", storeOp: "store" }] });
    }
    if (glass && caption?.panel) {
      pass.end();
      const { width: W, height: H } = this.canvas;
      const { panel, scale, frameW, frameH } = caption;
      const sx = W / frameW;
      const sy = H / frameH;
      const ix = panel.insetX * scale * sx;
      const top = panel.insetTop * scale * sy;
      const bottom = panel.insetBottom * scale * sy;
      const { rect: r } = this.placed;
      const rect = new Float32Array([
        r[0] + (ix / W) * 2,
        r[1] + (bottom / H) * 2,
        r[2] - (ix / W) * 2,
        r[3] - (top / H) * 2,
      ]);
      const w = this.placed.w - ix * 2;
      const h = this.placed.h - top - bottom;
      const radius = panel.radius * scale * Math.min(sx, sy);
      glass.draw(enc, view, W, H, rect, w, h, Math.min(radius, w / 2, h / 2));
      pass = enc.beginRenderPass({ colorAttachments: [{ view, loadOp: "load", storeOp: "store" }] });
    }
    if (this.logo) {
      d.queue.writeBuffer(this.logoBuffer, 0, this.logoQuad(this.logo.layer));
      pass.setPipeline(this.overlayPipeline);
      pass.setBindGroup(0, this.logo.bind);
      pass.draw(6);
    }
    if (overlayBind) {
      pass.setPipeline(this.overlayPipeline);
      pass.setBindGroup(0, overlayBind);
      pass.draw(6);
    }
    pass.end();
    d.queue.submit([enc.finish()]);
  }

  private prepareOverlay(c: CaptionImage): GPUBindGroup {
    if (this.overlay?.key !== c.key) {
      const old = this.overlay?.texture;
      let texture = old && old.width === c.w && old.height === c.h ? old : null;
      if (!texture) {
        old?.destroy();
        texture = this.device.createTexture({
          size: [c.w, c.h],
          format: "rgba8unorm",
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
        });
      }
      this.device.queue.copyExternalImageToTexture({ source: c.source }, { texture, premultipliedAlpha: true }, [c.w, c.h]);
      const bind =
        texture === old && this.overlay
          ? this.overlay.bind
          : this.device.createBindGroup({
              layout: this.overlayPipeline.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: this.sampler },
                { binding: 2, resource: { buffer: this.rectBuffer } },
                { binding: 3, resource: texture.createView() },
              ],
            });
      this.overlay = { key: c.key, texture, bind };
    }

    const sx = this.canvas.width / c.frameW;
    const sy = this.canvas.height / c.frameH;
    const cx = (c.x + c.w / 2) * sx;
    const cy = (c.y + c.h / 2) * sy;
    const hw = (c.w * c.scale * sx) / 2;
    const hh = (c.h * c.scale * sy) / 2;
    const W = this.canvas.width;
    const H = this.canvas.height;
    const rect = this.rectScratch;
    rect[0] = ((cx - hw) / W) * 2 - 1;
    rect[1] = 1 - ((cy + hh) / H) * 2;
    rect[2] = ((cx + hw) / W) * 2 - 1;
    rect[3] = 1 - ((cy - hh) / H) * 2;
    this.device.queue.writeBuffer(this.rectBuffer, 0, rect);
    this.placed.rect.set(rect);
    this.placed.w = hw * 2;
    this.placed.h = hh * 2;
    return this.overlay!.bind;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.overlay?.texture.destroy();
    this.overlay = null;
    this.logo?.texture.destroy();
    this.logo = null;
    this.photo?.texture.destroy();
    this.photo = null;
    this.glass?.destroy();
    this.glass = null;
    this.rectBuffer.destroy();
    this.logoBuffer.destroy();
    this.photoBuffer.destroy();
    this.photoPlaceBuffer.destroy();
    this.placeBuffer.destroy();
    this.coverBuffer.destroy();
    this.auraBuffer.destroy();
    try {
      this.ctx.unconfigure();
    } catch {
      // Canvas context may already be lost or unconfigured.
    }
  }
}
