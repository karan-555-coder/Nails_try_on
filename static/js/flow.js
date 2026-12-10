// Optical-flow hand tracking between detections.
//
// On many laptops the hand detector only manages ~10 frames per second, so on
// its own the nails either trail a moving hand or the camera picture has to be
// shown late. This module follows the hand landmarks from frame to frame with
// pyramidal Lucas–Kanade optical flow on a small grey copy of every camera
// frame (about a millisecond a frame), so nails track the current frame at the
// full camera rate; each new detection then corrects any drift.
//
// Each step fits one robust affine motion to all 21 points (the hand moves
// mostly as a whole, and textureless points can't drift off on their own),
// then adds each point's own well-measured deviation (fingers bending).

const FW = 320;              // width of the grey copy (finer than 240: steadier, more precise points)
const LEVELS = 4;            // pyramid levels (320 .. 40 px): handles ~40 px of motion per frame, i.e. a fast-moving hand
const R = 5;                 // window radius (11 x 11)
const ITERS = 8;
const KEEP = 14;             // frames kept (covers a slow detection's latency)

function downsample(src) {
  const w = src.w >> 1, h = src.h >> 1, d = new Float32Array(w * h), s = src.d, sw = src.w;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = 2 * y * sw + 2 * x;
    d[y * w + x] = (s[i] + s[i + 1] + s[i + sw] + s[i + sw + 1]) * 0.25;
  }
  return { w, h, d };
}

const sample = (im, x, y) => {
  if (x < 0) x = 0; else if (x > im.w - 1.001) x = im.w - 1.001;
  if (y < 0) y = 0; else if (y > im.h - 1.001) y = im.h - 1.001;
  const xi = x | 0, yi = y | 0, fx = x - xi, fy = y - yi, i = yi * im.w + xi, d = im.d;
  const a = d[i] + (d[i + 1] - d[i]) * fx, b = d[i + im.w] + (d[i + im.w + 1] - d[i + im.w]) * fx;
  return a + (b - a) * fy;
};

const N = (2 * R + 1) ** 2;
const T = new Float32Array(N), GX = new Float32Array(N), GY = new Float32Array(N);

/**
 * Track one point from image pyramid A to B. `p` in level-0 pixels.
 * Returns {x, y, q}: q in [0, 1] = how well the point was measured.
 */
function lk(A, B, p) {
  let gx = 0, gy = 0, q = 0;
  for (let L = LEVELS - 1; L >= 0; L--) {
    const a = A[L], b = B[L], s = 1 / (1 << L);
    const px = p.x * s, py = p.y * s;
    let sxx = 0, sxy = 0, syy = 0, k = 0;
    for (let wy = -R; wy <= R; wy++) for (let wx = -R; wx <= R; wx++, k++) {
      const x = px + wx, y = py + wy;
      T[k] = sample(a, x, y);
      const ix = (sample(a, x + 1, y) - sample(a, x - 1, y)) * 0.5;
      const iy = (sample(a, x, y + 1) - sample(a, x, y - 1)) * 0.5;
      GX[k] = ix; GY[k] = iy;
      sxx += ix * ix; sxy += ix * iy; syy += iy * iy;
    }
    const det = sxx * syy - sxy * sxy;
    const tr = sxx + syy, minEig = (tr - Math.sqrt(Math.max(0, tr * tr - 4 * det))) / 2 / N;
    if (det > 1e-6 && minEig >= 0.5) {               // else a flat patch: no information at this level
      let vx = 0, vy = 0, err = 0;
      for (let it = 0; it < ITERS; it++) {
        let bx = 0, by = 0; err = 0; k = 0;
        for (let wy = -R; wy <= R; wy++) for (let wx = -R; wx <= R; wx++, k++) {
          const diff = T[k] - sample(b, px + gx + vx + wx, py + gy + vy + wy);
          bx += diff * GX[k]; by += diff * GY[k]; err += Math.abs(diff);
        }
        const dx = (syy * bx - sxy * by) / det, dy = (sxx * by - sxy * bx) / det;
        vx += dx; vy += dy;
        if (dx * dx + dy * dy < 1e-3) break;
      }
      gx += vx; gy += vy;
      if (L === 0) q = Math.min(1, minEig / 20) * Math.max(0, 1 - err / N / 25);
    }
    if (L > 0) { gx *= 2; gy *= 2; }
  }
  return { x: p.x + gx, y: p.y + gy, q };
}

/** Weighted least-squares affine map src -> dst, or null. */
function fitAffine(src, dst, w) {
  const M = [0, 0, 0, 0, 0, 0, 0, 0, 0], bx = [0, 0, 0], by = [0, 0, 0];
  let n = 0;
  src.forEach((s, i) => {
    if (!(w[i] > 0)) return;
    const v = [s.x, s.y, 1];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) M[r * 3 + c] += w[i] * v[r] * v[c];
      bx[r] += w[i] * v[r] * dst[i].x; by[r] += w[i] * v[r] * dst[i].y;
    }
    n++;
  });
  if (n < 5) return null;
  const [a, b, c, d, e, f, g, h, k] = M;
  const det = a * (e * k - f * h) - b * (d * k - f * g) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-9) return null;
  const inv = [e * k - f * h, c * h - b * k, b * f - c * e, f * g - d * k, a * k - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d];
  const solve = (v) => [0, 1, 2].map((r) => (inv[r * 3] * v[0] + inv[r * 3 + 1] * v[1] + inv[r * 3 + 2] * v[2]) / det);
  return { ax: solve(bx), ay: solve(by) };
}
const applyA = (A, p) => ({ x: A.ax[0] * p.x + A.ax[1] * p.y + A.ax[2], y: A.ay[0] * p.x + A.ay[1] * p.y + A.ay[2] });

export class HandFlow {
  constructor() {
    this.cv = document.createElement('canvas');
    this.ctx = this.cv.getContext('2d', { willReadFrequently: true });
    this.frames = [];        // [{t, pyr}] oldest first
  }

  reset() { this.frames = []; }

  get latestT() { return this.frames.length ? this.frames[this.frames.length - 1].t : null; }

  /** Add a camera frame taken at time t (seconds). */
  push(video, t) {
    const vw = video.videoWidth || video.width, vh = video.videoHeight || video.height;
    if (!vw || !vh) return;
    const w = FW, h = Math.max(8, Math.round(FW * vh / vw));
    if (this.cv.width !== w || this.cv.height !== h) { this.cv.width = w; this.cv.height = h; this.frames = []; }
    this.ctx.drawImage(video, 0, 0, w, h);
    const px = this.ctx.getImageData(0, 0, w, h).data, g = new Float32Array(w * h);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2];
    const pyr = [{ w, h, d: g }];
    for (let L = 1; L < LEVELS; L++) pyr.push(downsample(pyr[L - 1]));
    this.frames.push({ t, pyr });
    if (this.frames.length > KEEP) this.frames.shift();
  }

  /**
   * Carry normalised points `pts` (as seen in the frame taken at time t0)
   * forward through every stored frame after t0. Returns the points at the
   * newest frame, or null if frame t0 is no longer stored.
   */
  follow(pts, t0) {
    const i0 = this.frames.findIndex((f) => Math.abs(f.t - t0) < 1e-4);
    if (i0 < 0) return null;
    let cur = pts;
    for (let i = i0 + 1; i < this.frames.length; i++) cur = this.step(this.frames[i - 1], this.frames[i], cur);
    return cur;
  }

  /** Points known at frame t0 -> the newest frame only if t0 is the frame just before it. */
  advance(pts, t0) {
    const n = this.frames.length;
    if (n < 2 || Math.abs(this.frames[n - 2].t - t0) > 1e-4) return this.follow(pts, t0);
    return this.step(this.frames[n - 2], this.frames[n - 1], pts);
  }

  /** One frame-to-frame step for a hand's 21 normalised points. */
  step(fa, fb, pts) {
    const { w, h } = fa.pyr[0];
    const P = pts.map((p) => ({ x: p.x * w, y: p.y * h }));
    const Q = P.map((p) => lk(fa.pyr, fb.pyr, p));
    const wts = Q.map((q) => q.q);
    // Robust whole-hand motion: fit, drop points that disagree, refit.
    let A = fitAffine(P, Q, wts);
    if (A) {
      const res = Q.map((q, i) => { const a = applyA(A, P[i]); return Math.hypot(q.x - a.x, q.y - a.y); });
      const ok = res.filter((r, i) => wts[i] > 0).sort((x, y) => x - y);
      const lim = Math.max(1.2, 2.5 * (ok[ok.length >> 1] || 0));
      A = fitAffine(P, Q, wts.map((v, i) => (res[i] < lim ? v : 0))) || A;
    }
    if (!A) {                                          // too little texture: median translation
      const good = Q.map((q, i) => ({ dx: q.x - P[i].x, dy: q.y - P[i].y, q: q.q })).filter((d) => d.q > 0.2);
      if (good.length < 3) return pts;
      const med = (arr) => arr.sort((x, y) => x - y)[arr.length >> 1];
      const dx = med(good.map((d) => d.dx)), dy = med(good.map((d) => d.dy));
      return pts.map((p) => ({ x: p.x + dx / w, y: p.y + dy / h, z: p.z }));
    }
    const palm = Math.hypot(P[0].x - P[9].x, P[0].y - P[9].y) || 10;
    return P.map((p, i) => {
      const a = applyA(A, p);
      // A point's own deviation from the hand's motion (a finger bending), when measured well.
      const rx = Q[i].x - a.x, ry = Q[i].y - a.y;
      const r = Math.hypot(rx, ry), cap = palm * 0.08;
      const k = Math.min(1, Q[i].q * 1.5) * (r > cap ? cap / r : 1) * 0.8;
      return { x: (a.x + rx * k) / w, y: (a.y + ry * k) / h, z: pts[i].z };
    });
  }
}
