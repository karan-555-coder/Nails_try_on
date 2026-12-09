// Live nail fitting.
//
// Landmarks only give a finger's skeleton; this module looks at the actual
// pixels around each fingertip so the nail matches the real finger:
//  - measureHands(): finds both side edges of every finger across the nail bed,
//    giving its true width and centre line (smoothed over time in live mode);
//  - liveShade(): lifts the bare nail's own light, gloss and curvature from the
//    frame as a grey map, laid over the polish with soft-light so the polish
//    picks up the real highlights and shadows as the hand moves.

import { FINGERS } from './tracker.js';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const clamp01 = (v) => clamp(v, 0, 1);
const smooth = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };

/** Keeps a small readable copy of the hand region of the current frame. */
export class FrameSampler {
  constructor() {
    this.cv = document.createElement('canvas');
    this.ctx = this.cv.getContext('2d', { willReadFrequently: true });
    this.data = null;
  }

  capture(src, sw, sh, hands, maxDim = 420) {
    this.data = null;
    if (!hands.length) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const h of hands) for (const p of h.lms) {
      x0 = Math.min(x0, p.x * sw); y0 = Math.min(y0, p.y * sh);
      x1 = Math.max(x1, p.x * sw); y1 = Math.max(y1, p.y * sh);
    }
    const pad = 0.2 * Math.max(x1 - x0, y1 - y0);
    x0 = Math.max(0, Math.floor(x0 - pad)); y0 = Math.max(0, Math.floor(y0 - pad));
    x1 = Math.min(sw, Math.ceil(x1 + pad)); y1 = Math.min(sh, Math.ceil(y1 + pad));
    const bw = x1 - x0, bh = y1 - y0;
    if (!(bw >= 16 && bh >= 16)) return;
    const sc = Math.min(1, maxDim / Math.max(bw, bh));
    const w = Math.max(1, Math.round(bw * sc)), h = Math.max(1, Math.round(bh * sc));
    if (this.cv.width !== w || this.cv.height !== h) { this.cv.width = w; this.cv.height = h; }
    try {
      this.ctx.drawImage(src, x0, y0, bw, bh, 0, 0, w, h);
      this.data = this.ctx.getImageData(0, 0, w, h).data;
    } catch { this.data = null; return; }
    Object.assign(this, { x0, y0, sx: w / bw, sy: h / bh, sw, sh, w, h });
  }

  /** Bilinear RGB at normalised source coordinates into `out`; false if outside the copy. */
  rgb(nx, ny, out) {
    const x = (nx * this.sw - this.x0) * this.sx - 0.5, y = (ny * this.sh - this.y0) * this.sy - 0.5;
    if (!(x >= 0 && y >= 0 && x < this.w - 1 && y < this.h - 1)) return false;
    const xi = x | 0, yi = y | 0, fx = x - xi, fy = y - yi, d = this.data;
    const i00 = (yi * this.w + xi) * 4, i10 = i00 + 4, i01 = i00 + this.w * 4, i11 = i01 + 4;
    for (let k = 0; k < 3; k++) {
      const a = d[i00 + k] + (d[i10 + k] - d[i00 + k]) * fx;
      const b = d[i01 + k] + (d[i11 + k] - d[i01 + k]) * fx;
      out[k] = a + (b - a) * fy;
    }
    return true;
  }
}

// ---------------------------------------------------------------- finger width & centre

// Cross-sections over the nail bed, as fractions of the tip–DIP length from the tip landmark.
const ROWS = [-0.3, -0.24, -0.18, -0.12, -0.06, 0];
const NS = 44;              // samples across each cross-section
const SPAN = 1.7;           // search ± this many prior half-widths
const fingerState = new Map();

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

/**
 * Measure every finger of every hand; sets hand.meas[i] = {c, wr, end} where c is
 * the finger's centre at the tip landmark (normalised), wr its width as a
 * fraction of the tip–DIP length and end where the fingertip really ends (see
 * fingertipEnd; null if unknown), or null where nothing usable was found.
 */
export function measureHands(sampler, hands, live, fresh = true) {
  if (fingerState.size > 80) fingerState.clear();
  for (const hand of hands) hand.meas = sampler.data ? measureHand(sampler, hand, live, fresh) : null;
}

/**
 * `fresh` = false (live, between captures): reuse each finger's smoothed width
 * and offset, re-anchored to the current landmarks, without sampling pixels.
 */
function measureHand(s, hand, live, fresh) {
  const W = s.sw, H = s.sh;
  const P = hand.lms.map((p) => ({ x: p.x * W, y: p.y * H }));
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const fingerW = Math.max(dist(P[5], P[17]) * 0.25, dist(P[0], P[9]) * 0.2);
  const c = [0, 0, 0];
  const col = new Float32Array(NS * 3), ok = new Uint8Array(NS);

  return FINGERS.map((f, i) => {
    const T = P[f.tip], D = P[f.dip], Ld = dist(T, D);
    if (Ld < 4) return null;
    const u = { x: (T.x - D.x) / Ld, y: (T.y - D.y) / Ld }, v = { x: -u.y, y: u.x };
    const hp = fingerW * f.k / f.nr / 2;            // prior half-width of the finger
    if (hp * s.sx < 3) return null;                  // too small in the frame to measure
    const anchor = (q, off, end) => ({ c: { x: (T.x + v.x * off) / W, y: (T.y + v.y * off) / H }, wr: (2 * hp * q) / Ld, end });
    if (live && !fresh) {
      const st = fingerState.get(`${hand.key}:${i}`);
      return st ? anchor(st.q, st.off * hp, st.end) : null;
    }

    const lefts = [], rights = [], strengths = [];
    for (const ra of ROWS) {
      const cx = T.x + u.x * ra * Ld, cy = T.y + u.y * ra * Ld;
      for (let j = 0; j < NS; j++) {
        const b = (j / (NS - 1) * 2 - 1) * SPAN * hp;
        ok[j] = s.rgb((cx + v.x * b) / W, (cy + v.y * b) / H, c) ? 1 : 0;
        col[j * 3] = c[0]; col[j * 3 + 1] = c[1]; col[j * 3 + 2] = c[2];
      }
      // Strongest colour edge on each side, favouring edges near the expected width.
      let bl = null, sl = 0, gl = 0, br = null, sr = 0, gr = 0;
      for (let j = 1; j < NS - 1; j++) {
        if (!ok[j - 1] || !ok[j + 1]) continue;
        const dr = col[j * 3 + 3] - col[j * 3 - 3], dg = col[j * 3 + 4] - col[j * 3 - 2], db = col[j * 3 + 5] - col[j * 3 - 1];
        const g = Math.sqrt(dr * dr + dg * dg + db * db);
        const b = (j / (NS - 1) * 2 - 1) * SPAN * hp, ab = Math.abs(b) / hp;
        if (ab < 0.55) continue;
        // Edges well inside the finger are usually polish or the nail's own rim, not the finger's side.
        const sig = ab < 1 ? 0.3 : 0.6;
        const sc = g * (0.3 + 0.7 * Math.exp(-(((ab - 1) / sig) ** 2)));
        if (b < 0 && sc > sl) { sl = sc; bl = b; gl = g; }
        else if (b > 0 && sc > sr) { sr = sc; br = b; gr = g; }
      }
      if (bl !== null && br !== null) { lefts.push(bl); rights.push(br); strengths.push(Math.min(gl, gr)); }
    }

    let q = 1, off = 0;                              // width relative to prior, centre offset (px)
    if (lefts.length >= 3) {
      const l = median(lefts), r = median(rights);
      const width = r - l, centre = (l + r) / 2;
      let conf = clamp01((median(strengths) - 12) / 28) * clamp01((lefts.length - 2) / 3);
      if (Math.abs(centre) > 0.45 * hp) conf *= 0.4;   // lopsided: probably caught a neighbour
      // Width only half-trusted: on its own it is about as accurate as the palm
      // estimate (checked against measured nail outlines), together they do better.
      q = 1 + (clamp(width / (2 * hp), 0.8, 1.4) / 1.06 - 1) * conf * 0.5;
      off = clamp(centre, -0.4 * hp, 0.4 * hp) * conf;
    }

    const raw = fingertipEnd(s, T, u, v, Ld, W, H);
    let end = raw;
    if (live) {
      const key = `${hand.key}:${i}`, st = fingerState.get(key);
      const offR = off / hp;
      let miss = 0;
      if (st) {
        const a = Math.abs(q - st.q) / st.q > 0.25 ? 0.06 : 0.25;   // sudden jumps adapt slowly
        q = st.q + (q - st.q) * a;
        off = (st.off + (offR - st.off) * 0.3) * hp;
        // Fingertip end: follow it steadily; after a few missed probes it is "unknown" again.
        if (raw != null && st.end != null) end = st.end + (raw - st.end) * (Math.abs(raw - st.end) > 0.25 ? 0.15 : 0.35);
        else if (raw == null) { miss = (st.miss || 0) + 1; end = miss > 3 ? null : st.end; }
      }
      fingerState.set(key, { q, off: off / hp, end, miss });
    }
    return anchor(q, off, end);
  });
}

// ---------------------------------------------------------------- fingertip end

// Probe positions along the finger, in tip–DIP lengths from the tip landmark.
const PX = Array.from({ length: 43 }, (_, k) => -0.4 + k * 0.04);
const PB = [-0.18, -0.09, 0, 0.09, 0.18];
function toLab(r, g, b, out, o) {
  const f = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const R = f(r), G = f(g), B = f(b);
  const x = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047, y = 0.2126 * R + 0.7152 * G + 0.0722 * B, z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883;
  const h = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = h(x), fy = h(y), fz = h(z);
  out[o] = 116 * fy - 16; out[o + 1] = 500 * (fx - fy); out[o + 2] = 200 * (fy - fz);
}

/**
 * Where the finger actually ends along its axis (tip–DIP lengths past the tip
 * landmark), found as the point where the colour leaves the fingertip's own
 * colour for good; null if unclear. The tip landmark alone is often a third of
 * a nail off along the finger; this pins the nail's free edge to the real tip
 * (checked against measured nail outlines: median cuticle error 0.18 -> 0.11).
 */
function fingertipEnd(s, T, u, v, Ld, W, H) {
  const n = PX.length, lab = new Float32Array(n * 3), c = [0, 0, 0], cs = new Float32Array(PB.length * 3);
  for (let k = 0; k < n; k++) {
    let m = 0;
    for (const b of PB) {
      const x = T.x + (u.x * PX[k] + v.x * b) * Ld, y = T.y + (u.y * PX[k] + v.y * b) * Ld;
      if (s.rgb(x / W, y / H, c)) { toLab(c[0], c[1], c[2], cs, m * 3); m++; }
    }
    if (m < 3) return null;
    for (let ch = 0; ch < 3; ch++) {               // per-channel median over the cross-section
      const a = []; for (let j = 0; j < m; j++) a.push(cs[j * 3 + ch]);
      lab[k * 3 + ch] = median(a);
    }
  }
  const ref = [0, 1, 2].map((ch) => median(PX.flatMap((x, k) => (x > -0.4 && x < 0 ? [lab[k * 3 + ch]] : []))));
  const dist = PX.map((_, k) => Math.hypot(lab[k * 3] - ref[0], lab[k * 3 + 1] - ref[1], lab[k * 3 + 2] - ref[2]));
  let far = 0, nf = 0;
  PX.forEach((x, k) => { if (x > 0.6) { far += dist[k]; nf++; } });
  const thr = Math.max(18, nf ? 0.5 * far / nf : 0);
  for (let k = 0; k < n - 2; k++) {
    if (PX[k] < -0.05) continue;
    if (dist[k] > thr && dist[k + 1] > thr && dist[k + 2] > thr) {
      // Implausible ends are usually polish or a neighbouring finger.
      return PX[k] < 0.05 || PX[k] > 0.85 ? null : PX[k];
    }
  }
  return null;
}

// ---------------------------------------------------------------- real-nail shading

const SW = 20, SH = 28;                // shading map resolution (across × along)
const shades = new Map();

function boxBlur(a, w, h, r) {
  const t = new Float32Array(a.length), o = new Float32Array(a.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let k = -r; k <= r; k++) { const xx = x + k; if (xx >= 0 && xx < w) { s += a[y * w + xx]; n++; } }
    t[y * w + x] = s / n;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let k = -r; k <= r; k++) { const yy = y + k; if (yy >= 0 && yy < h) { s += t[yy * w + x]; n++; } }
    o[y * w + x] = s / n;
  }
  return o;
}

/**
 * Grey map (50% = no change) of the real nail under nail placement `n`, in the
 * nail texture's frame: x across the nail width, y from cuticle to the natural
 * free edge (0..g.natY). Draw it at (-g.W/2, 0, g.W, g.natY) with the nail's
 * transform and 'soft-light'. Returns null when it can't be sampled.
 */
export function liveShade(s, n, g, unmap, key, live, fresh = true) {
  if (!s.data || n.w < 14) return null;
  // Between captures the map (in the nail's own frame) is still valid: reuse it.
  if (live && !fresh) return shades.get(key)?.cv ?? null;
  const lx = n.w / g.W, ly = n.nailLen / g.natY, v = { x: -n.u.y, y: n.u.x };
  const N = SW * SH, lum = new Float32Array(N), msk = new Float32Array(N), c = [0, 0, 0];
  let valid = 0, sum = 0;
  for (let yy = 0; yy < SH; yy++) {
    const t = (yy + 0.5) / SH, ty = t * g.natY;
    const mt = smooth(0.14, 0.28, t) * (1 - smooth(0.48, 0.72, t));
    for (let xx = 0; xx < SW; xx++) {
      const a = (xx + 0.5) / SW - 0.5, tx = a * g.W;
      const p = unmap(n.base.x + v.x * tx * lx + n.u.x * ty * ly, n.base.y + v.y * tx * lx + n.u.y * ty * ly);
      const i = yy * SW + xx;
      if (s.rgb(p.x, p.y, c)) {
        lum[i] = (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
        msk[i] = mt * (1 - smooth(0.62, 0.92, Math.abs(a) * 2));
        valid++; sum += lum[i];
      } else lum[i] = -1;
    }
  }
  if (valid < N * 0.6) return null;
  const fill = sum / valid;
  for (let i = 0; i < N; i++) if (lum[i] < 0) lum[i] = fill;

  const fine = boxBlur(lum, SW, SH, 1), broad = boxBlur(lum, SW, SH, 4);
  let mean = 0, mw = 0;
  for (let i = 0; i < N; i++) { mean += broad[i] * msk[i]; mw += msk[i]; }
  if (mw < 1) return null;
  mean = Math.max(0.04, mean / mw);

  let st = shades.get(key);
  if (!st) {
    if (shades.size > 40) shades.clear();
    const cv = document.createElement('canvas');
    cv.width = SW; cv.height = SH;
    const cx = cv.getContext('2d');
    st = { cv, cx, img: cx.createImageData(SW, SH), val: null };
    shades.set(key, st);
  }
  const val = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const b = Math.max(0.04, broad[i]);
    val[i] = clamp01(0.5 + 0.8 * (fine[i] - b) / b + 0.3 * (b - mean) / mean);
  }
  if (live && st.val) for (let i = 0; i < N; i++) val[i] = st.val[i] * 0.5 + val[i] * 0.5;
  st.val = val;
  // Live: a bright webcam nail would wash the polish out; only let it add
  // shadow and shape, plus a little of its gloss.
  if (live) for (let i = 0; i < N; i++) val[i] = Math.min(val[i], 0.56);
  const o = st.img.data;
  for (let i = 0; i < N; i++) {
    o[i * 4] = o[i * 4 + 1] = o[i * 4 + 2] = Math.round(val[i] * 255);
    o[i * 4 + 3] = Math.round(msk[i] * 255);
  }
  st.cx.putImageData(st.img, 0, 0);
  return st.cv;
}
