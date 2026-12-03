import { HISTORY_ROWS, type AuraFrame } from "../aura";

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Simplified 2D canvas audio visualizer fallback covering all 5 aura styles. */
export function drawAura2D(g: Ctx2D, W: number, H: number, a: AuraFrame) {
  const { low, mid, high } = a.levels;
  const energy = (low + mid + high) / 3;
  const style = a.style ?? "aura";

  if (style === "halo") {
    const short = Math.min(W, H);
    const baseR = short * (0.22 + 0.05 * low);
    const grad = g.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, short * 0.55);
    grad.addColorStop(0, a.palette[0] + "44");
    grad.addColorStop(1, "#00000000");
    g.fillStyle = grad;
    g.fillRect(0, 0, W, H);

    a.palette.forEach((col, k) => {
      g.strokeStyle = col;
      g.lineWidth = Math.max(2, short / 240);
      g.beginPath();
      for (let i = 0; i <= 120; i++) {
        const ang = (i / 120) * Math.PI * 2;
        const r =
          baseR * (0.94 + k * 0.06) +
          Math.sin(ang * (5 + k * 4) + a.time * (1.2 + k * 0.5)) *
            short *
            0.02 *
            (0.2 + (k === 0 ? low : k === 1 ? mid : high));
        const x = W / 2 + Math.cos(ang) * r;
        const y = H / 2 + Math.sin(ang) * r;
        if (i === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      }
      g.closePath();
      g.stroke();
    });
    return;
  }

  if (style === "kure") {
    const short = Math.min(W, H);
    const punch = a.levels.punch ?? 0;
    const r = short * (0.25 + 0.035 * low + 0.03 * punch);
    const glow = g.createRadialGradient(W / 2, H / 2, r * 0.8, W / 2, H / 2, r * (1.7 + energy));
    glow.addColorStop(0, a.palette[1] + "55");
    glow.addColorStop(1, "#00000000");
    g.fillStyle = glow;
    g.fillRect(0, 0, W, H);
    g.beginPath();
    for (let i = 0; i <= 96; i++) {
      const ang = (i / 96) * Math.PI * 2;
      const rr =
        r *
        (1 +
          Math.sin(ang * 3 + a.time * 0.9) * (0.04 + 0.1 * low) +
          Math.sin(ang * 7 - a.time * 1.5) * (0.01 + 0.04 * mid));
      const x = W / 2 + Math.cos(ang) * rr;
      const y = H / 2 + Math.sin(ang) * rr;
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    const body = g.createRadialGradient(W / 2 - r * 0.35, H / 2 - r * 0.4, r * 0.05, W / 2, H / 2, r * 1.1);
    body.addColorStop(0, "#ffffffcc");
    body.addColorStop(0.18, a.palette[2]);
    body.addColorStop(0.7, a.palette[0]);
    body.addColorStop(1, a.palette[1]);
    g.fillStyle = body;
    g.fill();
    return;
  }

  if (style === "spektrum") {
    for (let k = 0; k < 8; k++) {
      const depth = k / 7;
      const baseY = H * (0.3 + depth * 0.54);
      const band = k >= 5 ? low : k >= 2 ? mid : high;
      const amp = H * (0.018 + 0.07 * (0.35 * energy + 0.65 * band));
      g.beginPath();
      for (let x = 0; x <= W; x += 6) {
        const u = x / W - 0.5;
        const env = Math.exp(-u * u * 3);
        const y = baseY - Math.sin(u * (5 + k) + a.time * (0.5 + depth * 0.4)) * amp * env;
        if (x === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      }
      g.strokeStyle = a.palette[k % 3];
      g.lineWidth = Math.max(1.5, H / 450);
      g.stroke();
    }
    return;
  }

  if (style === "akis") {
    // Stacked horizontal wave ridges ("Sırtlar"): back to front with dark bodies hiding rows behind.
    const rows = Math.min(18, HISTORY_ROWS);
    const bottom = H * 0.88;
    const top = H * 0.14;
    const gap = (bottom - top) / rows;
    const stepX = Math.max(4, Math.round(W / 120));
    g.save();
    g.lineWidth = Math.max(1.2, H / 540);
    for (let i = rows - 1; i >= 0; i--) {
      const hIdx = Math.min(HISTORY_ROWS - 1, Math.round((i / rows) * HISTORY_ROWS)) * 4;
      const rLow = a.history ? a.history[hIdx] : low;
      const rMid = a.history ? a.history[hIdx + 1] : mid;
      const rHigh = a.history ? a.history[hIdx + 2] : high;
      const baseY = bottom - i * gap;
      const age = i / rows;
      g.beginPath();
      g.moveTo(0, H);
      for (let x = 0; x <= W; x += stepX) {
        const u = (x / W - 0.5) * 2;
        const env = Math.exp(-u * u * 5.5);
        const w1 = Math.sin(u * 4.5 + i * 1.7 + a.time * 0.8) * 0.5 + 0.5;
        const w2 = Math.sin(u * 13 - i * 2.3 - a.time * 1.3) * 0.5 + 0.5;
        const w3 = Math.sin(u * 29 + i * 3.1) * 0.5 + 0.5;
        const amp = gap * (0.25 + env * (0.8 + 2.8 * rLow * w1 + 1.4 * rMid * w2 + 0.5 * rHigh * w3));
        g.lineTo(x, baseY - amp);
      }
      g.lineTo(W, H);
      g.closePath();
      g.fillStyle = "#06080d";
      g.fill();
      g.strokeStyle = i === 0 ? a.palette[1] : a.palette[2];
      g.globalAlpha = 0.35 + 0.65 * (1 - age);
      g.stroke();
    }
    g.restore();
    return;
  }

  a.palette.forEach((c, i) => {
    const t = a.time * (0.04 + i * 0.012) + i * 2;
    const x = W / 2 + Math.sin(t) * W * 0.35;
    const y = H / 2 + Math.cos(t * 0.8) * H * 0.3;
    const r = Math.max(W, H) * 0.7;
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, c + "bb");
    grad.addColorStop(1, c + "00");
    g.fillStyle = grad;
    g.fillRect(0, 0, W, H);
  });
  g.strokeStyle = "rgba(255,255,255,0.45)";
  g.lineWidth = Math.max(1, H / 600);
  g.beginPath();
  for (let x = 0; x <= W; x += 4) {
    const u = x / W;
    const env = Math.pow(Math.sin(Math.PI * u), 1.6);
    const y = H / 2 + (0.006 + 0.11 * energy) * H * env * Math.sin(u * 5 + a.time * 0.5);
    if (x === 0) g.moveTo(x, y);
    else g.lineTo(x, y);
  }
  g.stroke();
}
