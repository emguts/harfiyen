// WGSL fragment & vertex shader for all 5 WebGPU Aura visualizers.

/** "Ufuk" / "Sırtlar" show this many rows of the voice's past, front ("now") to back. */
export const HISTORY_ROWS = 24;
/** Seconds between two rows. */
export const HISTORY_STEP = 0.2;

export const AURA_SHADER = /* wgsl */ `
struct Aura {
  res: vec2f,
  time: f32,
  style: f32,
  levels: vec4f,
  c1: vec4f,
  c2: vec4f,
  c3: vec4f,
  hist: array<vec4f, ${HISTORY_ROWS}>,
};
@group(0) @binding(0) var<uniform> a: Aura;

struct VsOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f };

@vertex fn vs_aura(@builtin(vertex_index) i: u32) -> VsOut {
  var p = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  var o: VsOut;
  o.pos = vec4f(p[i], 0, 1);
  o.uv = vec2f((p[i].x + 1) * 0.5, (1 - p[i].y) * 0.5);
  return o;
}

fn hash(p: vec2f) -> f32 {
  return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453);
}

const PI = 3.14159265;

// Sine-free hash: stays stable for large inputs (long recordings).
fn hash2(p: vec2f) -> f32 {
  var p3 = fract(vec3f(p.x, p.y, p.x) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Mesh gradient: four colour points drifting on slow Lissajous paths,
// blended by inverse-distance weights. Sound only nudges it.
fn mesh(uv: vec2f, aspect: f32, t: f32, energy: f32) -> vec3f {
  let deep = mix(a.c1.rgb, a.c3.rgb, 0.5) * 0.28;
  var pts = array<vec2f, 4>(
    vec2f(0.5 + 0.38 * sin(t * 0.050 + 0.0), 0.5 + 0.34 * cos(t * 0.043 + 1.0)),
    vec2f(0.5 + 0.40 * sin(t * 0.037 + 2.1), 0.5 + 0.36 * cos(t * 0.058 + 3.0)),
    vec2f(0.5 + 0.36 * sin(t * 0.061 + 4.2), 0.5 + 0.32 * cos(t * 0.031 + 5.1)),
    vec2f(0.5 + 0.30 * sin(t * 0.029 + 1.3), 0.5 + 0.30 * cos(t * 0.047 + 0.4))
  );
  var cols = array<vec3f, 4>(a.c1.rgb, a.c2.rgb, a.c3.rgb, deep);
  var acc = vec3f(0.0);
  var wsum = 0.0;
  for (var k = 0; k < 4; k++) {
    let d = (uv - pts[k]) * vec2f(aspect, 1.0);
    // The deep point spreads less when the voice is loud: more colour.
    let reach = select(1.0, 1.0 - 0.35 * energy, k == 3);
    let w = 1.0 / (pow(dot(d, d), 1.15) * reach + 0.015);
    acc += cols[k] * w;
    wsum += w;
  }
  return acc / wsum;
}

// One soft ribbon: a slow wave across the frame, tapered at the ends.
fn ribbon(uv: vec2f, t: f32, level: f32, k: f32, px: f32) -> f32 {
  let x = uv.x;
  let env = pow(sin(PI * x), 1.6);
  let wave = sin(x * (4.0 + 1.7 * k) + t * (0.45 + 0.18 * k) + k * 2.1)
           * (0.65 + 0.35 * sin(x * 2.2 - t * 0.21 + k));
  let y = 0.5 + (0.006 + 0.11 * level) * env * wave + (k - 1.0) * 0.012;
  let d = abs(uv.y - y) / px; // distance in output pixels
  let w = 1.1 * (a.res.y / 1080.0) + 0.6;
  let core = exp(-d * d / (2.0 * w * w));
  let glow = exp(-d / (22.0 * a.res.y / 1080.0));
  return (core * 0.55 + glow * 0.12) * (0.25 + 0.75 * level) * env;
}

// Style 1 ("halo"): Silky multi-layered harmonic voice orb (Siri / fluid interference rings).
fn draw_halo(uv: vec2f, aspect: f32, t: f32, low: f32, mid: f32, high: f32, punch: f32) -> vec3f {
  let p = (uv - 0.5) * vec2f(aspect, 1.0) * 2.0;
  let r = length(p);
  let ang = atan2(p.y, p.x);
  let energy = (low + mid + high) / 3.0;

  // Deep velvet backdrop with subtle core glow.
  var col = mix(a.c1.rgb, a.c3.rgb, 0.45) * (0.08 + (0.20 + 0.18 * energy) * exp(-r * r * 2.4));

  // Five silky overlapping harmonic ribbons around the orb.
  for (var k = 0; k < 5; k++) {
    let fk = f32(k);
    let phase = fk * 1.25 + t * (0.55 + fk * 0.14);
    let deform = sin(ang * 3.0 + phase) * 0.055 * (0.25 + low)
               + cos(ang * 5.0 - phase * 1.3) * 0.042 * (0.20 + mid)
               + sin(ang * 8.0 + phase * 1.7) * 0.026 * (0.15 + high);
    let targetR = 0.36 + fk * 0.032 + 0.08 * energy + 0.05 * punch * (1.0 + fk * 0.3) + deform;
    let d = abs(r - targetR);

    // Silky Gaussian core + wide atmospheric bloom.
    let core = exp(-d * d * 1800.0);
    let halo = exp(-d * 14.0) * 0.42 + 0.0045 / (d + 0.012);
    let cMix = select(mix(a.c1.rgb, a.c2.rgb, fk * 0.35), mix(a.c2.rgb, a.c3.rgb, (fk - 2.0) * 0.4), fk >= 2.0);
    let tint = mix(cMix, vec3f(1.0), core * 0.65);
    col += tint * (core * (0.65 + 0.5 * punch) + halo * (0.22 + 0.45 * energy + 0.35 * punch));
  }

  return col;
}

// Style 2 ("spektrum" / "Ufuk"): flying over the voice's recent past, retro.
const ROWS = ${HISTORY_ROWS};
const STEP = ${HISTORY_STEP};
const HORIZON_Y = 0.42;
const CAM_H = 0.66;
const Z_STEP = 0.36;

fn row_height(x: f32, ts: f32, h: vec4f) -> f32 {
  let wl = sin(x * 1.3 + ts * 0.9) * 0.5 + 0.5;
  let wm = sin(x * 3.1 - ts * 1.7 + sin(x * 1.1 + ts)) * 0.5 + 0.5;
  let wh = sin(x * 9.0 + ts * 4.0) * 0.5 + 0.5;
  return 0.015 + 0.2 * h.x * wl + 0.3 * h.y * wm + 0.07 * h.z * wh + 0.1 * h.w;
}

fn draw_spektrum(uv: vec2f, aspect: f32, t: f32, low: f32, mid: f32, high: f32, punch: f32) -> vec3f {
  let energy = (low + mid + high) / 3.0;
  let deep = mix(a.c1.rgb, a.c3.rgb, 0.5) * 0.03;
  let haze = mix(a.c1.rgb, a.c3.rgb, 0.5) * 0.3 + mix(a.c2.rgb, a.c1.rgb, 0.5) * 0.1;
  let sx = (uv.x - 0.5) * aspect;
  var col = deep + haze * exp(-abs(uv.y - HORIZON_Y) * 8.0) * (0.7 + 0.6 * energy);
  let sc = vec2f(sx, uv.y) * 70.0;
  let hs = hash2(floor(sc));
  if (hs > 0.985 && uv.y < HORIZON_Y - 0.05) {
    let f = fract(sc) - 0.5;
    col += vec3f(0.8) * exp(-dot(f, f) * 60.0) * (0.4 + 0.4 * sin(t * (1.0 + hs * 3.0) + hs * 50.0)) * (0.5 + high);
  }

  let sunY = HORIZON_Y - 0.07;
  let R = 0.19;
  let sp = vec2f(sx, uv.y - sunY);
  let r = length(sp);
  if (r < R) {
    let v = clamp((uv.y - (sunY - R)) / (2.0 * R), 0.0, 1.0);
    let sun = mix(mix(a.c2.rgb, vec3f(1.0), 0.35), a.c1.rgb, v) * (0.85 + 0.35 * energy);
    let sy = (uv.y - sunY) / R;
    let band = fract(sy * 6.0 - t * 0.25);
    let cut = select(0.0, smoothstep(0.0, 0.04, (sy + 0.45) * 0.4 - band), sy > -0.45);
    col = mix(col, sun, 1.0 - cut);
  }
  col += a.c1.rgb * exp(-max(r - R, 0.0) * 9.0) * (0.18 + 0.35 * energy + 0.4 * punch);

  let n = a.c1.w;
  let phase = a.c2.w;
  let scale = a.res.y / 1080.0;
  let env = exp(-sx * sx * 0.9);
  let gz = clamp(CAM_H / max(uv.y - HORIZON_Y, 0.001), 1.0, 40.0);
  let gx = sx * gz * 3.2;
  let gd = abs(fract(gx + 0.5) - 0.5) * a.res.y / (gz * 3.2);
  let gw = (0.5 + 1.0 / gz) * scale;
  let grid = exp(-gd * gd / (2.0 * gw * gw)) * 0.45 * exp(-gz * 0.12);

  for (var i = ROWS - 1; i >= 0; i--) {
    let pos = f32(i) + phase;
    let z = 1.0 + pos * Z_STEP;
    let base = HORIZON_Y + CAM_H / z;
    let reach = env * CAM_H * 1.6 / pow(z, 0.7);
    if (uv.y < base - 0.72 * reach - 0.06) { continue; }
    let ts = (n - f32(i) + 1.0) * STEP;
    let h = a.hist[i];
    let crest = base - row_height(sx * z * 1.6, ts, h) * reach;
    let dy = uv.y - crest;

    let far = pos / f32(ROWS);
    let fog = 1.0 - exp(-(z - 1.0) * 0.25);
    let vis = (1.0 - smoothstep(f32(ROWS) - 2.0, f32(ROWS), pos)) * smoothstep(0.0, 1.0, pos);
    let tint = mix(mix(a.c2.rgb, a.c1.rgb, 0.3), a.c3.rgb, far);
    let bright = 0.5 + 1.1 * (h.x + h.y + h.z) / 3.0 + 0.6 * h.w;

    if (dy > 0.0) {
      let rim = exp(-dy * a.res.y / ((6.0 + 26.0 / z) * scale));
      var body = mix(deep, tint * 0.22 * bright, rim);
      body += tint * grid * (0.6 + 0.4 * bright);
      col = mix(col, mix(body, haze * 0.6, fog), 0.92 * vis);
    } else {
      col += tint * exp(dy * a.res.y / (14.0 * scale)) * 0.05 * bright * (1.0 - fog) * vis;
    }

    let lw = (0.6 + 2.4 / z) * scale;
    let d = abs(dy) * a.res.y;
    let ridge = exp(-d * d / (2.0 * lw * lw));
    col += mix(mix(tint, vec3f(1.0), 0.45), haze, fog) * ridge * bright * vis * (1.0 - 0.5 * fog);
  }
  return col;
}

// Style 3 ("kure"): a raymarched liquid orb.
fn orb_sdf(p: vec3f, t: f32, low: f32, mid: f32, high: f32, punch: f32) -> f32 {
  let r = 0.72 + 0.12 * low + 0.16 * punch;
  let n1 = sin(p.x * 2.1 + t * 0.90) * sin(p.y * 2.3 - t * 0.70) * sin(p.z * 1.9 + t * 0.80);
  let n2 = sin(p.x * 5.3 - t * 1.60) * sin(p.y * 4.7 + t * 1.30) * sin(p.z * 5.1 - t * 1.10);
  let n3 = sin(p.x * 11.0 + t * 2.4) * sin(p.y * 9.0 - t * 2.0) * sin(p.z * 10.0 + t * 2.2);
  return length(p) - r - n1 * (0.035 + 0.2 * low) - n2 * (0.008 + 0.095 * mid) - n3 * (0.002 + 0.032 * high);
}

fn orb_normal(p: vec3f, t: f32, low: f32, mid: f32, high: f32, punch: f32) -> vec3f {
  let e = vec2f(0.0015, -0.0015);
  return normalize(
    e.xyy * orb_sdf(p + e.xyy, t, low, mid, high, punch) +
    e.yyx * orb_sdf(p + e.yyx, t, low, mid, high, punch) +
    e.yxy * orb_sdf(p + e.yxy, t, low, mid, high, punch) +
    e.xxx * orb_sdf(p + e.xxx, t, low, mid, high, punch));
}

fn draw_kure(uv: vec2f, aspect: f32, t: f32, low: f32, mid: f32, high: f32, punch: f32) -> vec3f {
  let energy = (low + mid + high) / 3.0;
  let q = (uv - 0.5) * vec2f(aspect, -1.0) * 2.0;
  let deep = mix(a.c1.rgb, a.c3.rgb, 0.5);
  var col = deep * (0.05 + 0.10 * exp(-dot(q, q) * 0.8));

  let fit = max(1.0, 1.0 / aspect);
  let ro = vec3f(0.0, 0.0, 2.7 * fit);
  let rd = normalize(vec3f(q, -1.75));

  let b = dot(ro, rd);
  let c = dot(ro, ro) - 1.5 * 1.5;
  let h = b * b - c;
  var hit = false;
  var p = ro;
  if (h > 0.0) {
    var dist = max(0.0, -b - sqrt(h));
    for (var i = 0; i < 64; i++) {
      p = ro + rd * dist;
      let d = orb_sdf(p, t, low, mid, high, punch);
      if (d < 0.0015) { hit = true; break; }
      dist += d * 0.7;
      if (dist > -b + sqrt(h)) { break; }
    }
  }

  let miss = sqrt(max(0.0, dot(ro, ro) - b * b)) - (0.74 + 0.1 * low);
  let glow = exp(-max(miss, 0.0) * (5.0 - 2.0 * energy));
  col += mix(a.c1.rgb, a.c2.rgb, 0.5 + 0.5 * sin(t * 0.3)) * glow * (0.12 + 0.5 * energy + 0.8 * punch);

  if (hit) {
    let n = orb_normal(p, t, low, mid, high, punch);
    let v = -rd;
    let ndv = clamp(dot(n, v), 0.0, 1.0);
    let fres = pow(1.0 - ndv, 2.5);
    let L = normalize(vec3f(-0.5, 0.7, 0.6));
    let diff = clamp(dot(n, L), 0.0, 1.0);
    let spec = pow(clamp(dot(reflect(-L, n), v), 0.0, 1.0), 64.0);

    let rf = reflect(rd, n);
    let softbox = smoothstep(0.35, 0.75, rf.y) * smoothstep(1.0, 0.2, abs(rf.x));
    var s = mix(a.c1.rgb, a.c3.rgb, 0.5 - 0.5 * n.x) * (0.10 + 0.35 * diff);

    let ph = ndv * 2.2 + n.y * 0.6 + t * 0.05;
    let wts = 0.5 + 0.5 * cos(2.0 * PI * (ph + vec3f(0.0, 0.33, 0.67)));
    let film = (a.c1.rgb * wts.x + a.c2.rgb * wts.y + a.c3.rgb * wts.z) / (wts.x + wts.y + wts.z + 0.001);
    s += mix(film, vec3f(1.0), 0.15) * (0.25 + 1.35 * fres) * (0.8 + 0.5 * high);
    s += vec3f(1.0) * softbox * (0.22 + 0.25 * mid);
    s += vec3f(1.0) * spec * (0.7 + 0.9 * punch);
    s += mix(a.c3.rgb, vec3f(1.0), 0.3) * pow(1.0 - ndv, 5.0) * (0.7 + 0.8 * energy);
    col = s;
  }
  return col;
}

// Style 4 ("akis", shown as Sırtlar): stacked audio ridges.
fn n1(x: f32, s: f32) -> f32 {
  let i = floor(x);
  let f = fract(x);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(hash2(vec2f(i, s)), hash2(vec2f(i + 1.0, s)), u);
}

const RIDGE_MAX = 7.0;
fn ridge_squash(raw: f32) -> f32 {
  return RIDGE_MAX * (1.0 - exp(-raw / RIDGE_MAX));
}

fn ridge_height(x: f32, id: f32, h: vec4f, half_w: f32) -> f32 {
  let e = x / (half_w * 0.5);
  let env = exp(-e * e);
  let wl = n1(x * 9.0, id);
  let wm = n1(x * 26.0, id + 101.0);
  let wh = n1(x * 90.0, id + 211.0);
  let rest = n1(x * 40.0, id + 307.0) * 0.15;
  return ridge_squash(rest + env * (1.1 * wl * wl + h.x * 5.0 * wl * wl + h.y * 2.4 * wm + h.z * 0.7 * wh + h.w * 1.6 * wl));
}

fn draw_akis(uv: vec2f, aspect: f32, t: f32, low: f32, mid: f32, high: f32, punch: f32) -> vec3f {
  let energy = (low + mid + high) / 3.0;
  let ground = mix(a.c1.rgb, a.c3.rgb, 0.5) * 0.025;
  let sx = (uv.x - 0.5) * aspect;
  let half_w = aspect * 0.34;
  let bottom = 0.9;
  let gap = (bottom - 0.06) / (f32(ROWS) + RIDGE_MAX);
  let top = bottom - f32(ROWS) * gap;
  let scale = a.res.y / 1080.0;
  var col = ground + a.c1.rgb * 0.05 * exp(-dot(vec2f(sx, uv.y - 0.55), vec2f(sx, uv.y - 0.55)) * 6.0) * (0.7 + 0.6 * energy);

  let n = a.c1.w;
  let phase = a.c2.w;
  var peak = vec4f(0.0);
  for (var k = 0; k < ROWS; k++) { peak = max(peak, a.hist[k]); }
  let e = sx / (half_w * 0.5);
  let env = exp(-e * e);
  let tallest = ridge_squash(0.15 + env * (1.1 + 5.0 * peak.x + 2.4 * peak.y + 0.7 * peak.z + 1.6 * peak.w)) * gap + 2.0 / a.res.y;
  let i_back = min(ROWS - 1, i32(ceil((bottom - uv.y) / gap - phase)) + 1);
  let i_front = max(0, i32(floor((bottom - uv.y - tallest) / gap - phase)));
  if (i_back < ROWS - 2 && uv.y > top) { col = ground; }
  for (var i = i_back; i >= i_front; i--) {
    let pos = f32(i) + phase;
    let base = bottom - pos * gap;
    let h = a.hist[i];
    let id = n - f32(i) + 1.0;
    let ex = aspect / a.res.x;
    let r0 = ridge_height(sx, id, h, half_w) * gap;
    let crest = base - r0;
    let dy = uv.y - crest;
    let slope = (ridge_height(sx + ex, id, h, half_w) * gap - r0) / ex;
    let px = abs(dy) * a.res.y / sqrt(1.0 + slope * slope);
    let age = pos / f32(ROWS);
    let vis = (1.0 - smoothstep(f32(ROWS) - 2.0, f32(ROWS), pos)) * smoothstep(0.0, 1.0, pos);
    if (dy > 0.0) {
      col = mix(col, ground, vis);
    }
    let tint = mix(mix(a.c2.rgb, vec3f(1.0), 0.7), a.c1.rgb, age * 0.5);
    let lit = (0.6 + 0.5 * (1.0 - age)) * (0.85 + 0.45 * (h.x + h.y + h.z) / 3.0) + select(0.0, 0.8 * punch, i == 0);
    let line = 1.0 - smoothstep(0.9 * scale, 2.0 * scale, px);
    col = mix(col, tint * lit, line * vis);
    if (dy < 0.0) {
      col += tint * exp(dy * a.res.y / (10.0 * scale)) * 0.08 * lit * vis;
    }
  }
  let c = uv - 0.5;
  col *= 1.0 - 0.5 * dot(c, c);
  return col + (hash(floor(uv * a.res)) - 0.5) * 0.01;
}

@fragment fn fs_aura(in: VsOut) -> @location(0) vec4f {
  let aspect = a.res.x / a.res.y;
  let t = a.time;
  let low = a.levels.x;
  let mid = a.levels.y;
  let high = a.levels.z;
  let punch = a.levels.w;
  let energy = (low + mid + high) / 3.0;

  var col = vec3f(0.0);
  if (a.style > 3.5) {
    col = draw_akis(in.uv, aspect, t, low, mid, high, punch);
  } else if (a.style > 2.5) {
    col = draw_kure(in.uv, aspect, t, low, mid, high, punch);
  } else if (a.style > 1.5) {
    col = draw_spektrum(in.uv, aspect, t, low, mid, high, punch);
  } else if (a.style > 0.5) {
    col = draw_halo(in.uv, aspect, t, low, mid, high, punch);
  } else {
    let uvw = in.uv + 0.025 * vec2f(sin(in.uv.y * 3.0 + t * 0.17), cos(in.uv.x * 2.6 - t * 0.13));
    col = mesh(uvw, aspect, t, energy);
    col *= 0.62 + 0.22 * energy;

    let px = 1.0 / a.res.y;
    let kick = 0.35 * punch;
    col += mix(a.c1.rgb, vec3f(1.0), 0.55) * ribbon(in.uv, t, min(1.0, low + kick), 0.0, px);
    col += mix(a.c2.rgb, vec3f(1.0), 0.55) * ribbon(in.uv, t, min(1.0, mid + kick), 1.0, px);
    col += mix(a.c3.rgb, vec3f(1.0), 0.55) * ribbon(in.uv, t, min(1.0, high + kick), 2.0, px);
  }

  let v = in.uv - 0.5;
  col *= 1.0 - 0.55 * dot(v, v);
  col = col / (1.0 + col * 0.35);
  col += (hash(in.uv * a.res + fract(t)) - 0.5) / 255.0;
  return vec4f(col, 1.0);
}
`;
