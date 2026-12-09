// Live nail calibration.
//
// Landmarks only say where a finger is, not where its nail sits on it, so live
// nails placed from landmarks alone are off by up to a third of a nail and
// "swim" as the estimate changes. Photo mode gets the real nail outlines from
// the nail segmentation API; live, that API is far too slow per frame (seconds).
// But a nail's position on its finger never changes: so once, while the hand
// is held open and still, one frame is sent for segmentation and each nail's
// cuticle, free edge, centre line and width are stored in the finger's own
// frame (origin = tip landmark, axis = DIP -> tip, unit = tip–DIP length).
// From then on every live frame places each nail from that fixed fit, which
// is both accurate (measured, like photo mode) and steady (no per-frame guess).

import { fitNailOutlines, placeNails, nailNormals, tuckedFingers, FINGERS } from './tracker.js';

const MAX_DIM = 960;          // uploaded frame size
const STILL_MS = 450;         // hand must be this steady before a calibration shot
const RETRY_MS = 8000;        // wait before trying again after a poor result
const MAX_TRIES = 4;          // per hand, per appearance
const FORGET_MS = 6000;       // hand gone this long: maybe someone else, calibrate again

export class LiveCalibrator {
  constructor() {
    this.cal = new Map();     // hand label -> { fingers: [fit|null x5], n }
    this.busy = false;
    this.tries = new Map();   // label -> { n, last }
    this.hist = [];           // recent fingertip positions for the steadiness check
    this.lastSeen = 0;
    this.note = '';           // short status for the HUD
    this.onFitted = null;
  }

  reset() { this.cal.clear(); this.tries.clear(); this.hist = []; this.note = ''; }

  /** Give each hand its stored fit (hand.cal) for placeNails. */
  attach(hands) {
    for (const h of hands) h.cal = this.cal.get(h.label)?.fingers ?? null;
  }

  /**
   * Called every frame with the raw frame shown and the hands at its time.
   * Starts a calibration in the background when a not-yet-calibrated hand is
   * open, facing the camera and held still.
   */
  update(frameCanvas, hands, now) {
    if (hands.length) this.lastSeen = now;
    else if (now - this.lastSeen > FORGET_MS && this.cal.size) this.reset();
    if (this.busy || hands.length !== 1) { if (hands.length !== 1) this.hist = []; return; }
    const hand = hands[0];
    const have = this.cal.get(hand.label);
    if (have && have.n >= 4) return;
    const tr = this.tries.get(hand.label) || { n: 0, last: -1e9 };
    if (tr.n >= MAX_TRIES || now - tr.last < RETRY_MS) return;

    const W = frameCanvas.width, H = frameCanvas.height, L = hand.lms;
    const palm = Math.hypot((L[0].x - L[9].x) * W, (L[0].y - L[9].y) * H);
    this.hist.push({ t: now, tips: [4, 8, 12, 16, 20].map((k) => ({ x: L[k].x * W, y: L[k].y * H })) });
    while (this.hist.length && now - this.hist[0].t > STILL_MS) this.hist.shift();
    if (palm < 60 || this.hist.length < 5 || now - this.hist[0].t < STILL_MS * 0.8) return;
    const h0 = this.hist[0], h1 = this.hist[this.hist.length - 1];
    const moved = Math.max(...h1.tips.map((p, k) => Math.hypot(p.x - h0.tips[k].x, p.y - h0.tips[k].y)));
    if (moved > palm * 0.05) return;                         // still moving

    // Back of the hand to the camera, fingers open: every nail visible.
    const normals = nailNormals(hand, W, H), tucks = tuckedFingers(hand, W, H);
    const facing = normals.filter((n, i) => i > 0 && -n.z > 0.25).length;
    if (facing < 4 || tucks.some((t) => t > 0.3)) return;

    tr.n++; tr.last = now;
    this.tries.set(hand.label, tr);
    this.run(frameCanvas, { ...hand, lms: hand.lms.map((p) => ({ ...p })) });
  }

  async run(frameCanvas, hand) {
    this.busy = true;
    this.note = 'fitting nails…';
    try {
      // Copy the frame now: the ring buffer reuses its canvases.
      const sc = Math.min(1, MAX_DIM / Math.max(frameCanvas.width, frameCanvas.height));
      const cv = document.createElement('canvas');
      cv.width = Math.round(frameCanvas.width * sc); cv.height = Math.round(frameCanvas.height * sc);
      cv.getContext('2d').drawImage(frameCanvas, 0, 0, cv.width, cv.height);
      const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.9));
      const fd = new FormData();
      fd.append('file', blob, 'frame.jpg');
      const res = await fetch('/api/nails', { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { down: res.status >= 500 });
      const fingers = calibrate(hand, data.predictions.map((q) => q.points), cv.width, cv.height);
      const old = this.cal.get(hand.label);
      // Fingers this shot missed keep an earlier fit.
      if (old) fingers.forEach((f, i) => { if (!f) fingers[i] = old.fingers[i]; });
      const n = fingers.filter(Boolean).length;
      if (n >= 3 && (!old || n > old.n)) {
        this.cal.set(hand.label, { fingers, n });
        this.onFitted?.(n);
      }
    } catch (e) {
      console.warn('Live nail calibration unavailable', e);
      if (e.down) this.tries.set(hand.label, { n: MAX_TRIES, last: performance.now() });   // API down: stop asking
    } finally {
      this.busy = false;
      this.note = '';
    }
  }
}

/**
 * Turn nail outlines (pixels of a W x H frame) into per-finger fits in the
 * finger's own frame: cut/free = cuticle and free edge along the finger, cen =
 * centre offset across it (all in tip–DIP lengths), kw = real nail width over
 * the landmark width estimate. Implausible fits are dropped.
 */
export function calibrate(hand, polygons, W, H) {
  const bare = { ...hand, fits: null, fitted: false, cal: null, meas: null };
  const h = { ...bare };
  fitNailOutlines([h], polygons, W, H);
  // Landmark-only nail widths at this moment, to express the real width relative to them.
  const est = placeNails(bare, (p) => ({ x: p.x * W, y: p.y * H }), W, H);
  const L = hand.lms;
  return FINGERS.map((f, i) => {
    const fit = h.fits?.[i];
    const e = est.find((n) => n.finger === i);
    if (!fit || !e) return null;
    const T = { x: L[f.tip].x * W, y: L[f.tip].y * H }, D = { x: L[f.dip].x * W, y: L[f.dip].y * H };
    const Ld = Math.hypot(T.x - D.x, T.y - D.y);
    if (Ld < 6) return null;
    const u = { x: (T.x - D.x) / Ld, y: (T.y - D.y) / Ld }, v = { x: -u.y, y: u.x };
    const rel = (q) => ({ x: q.x * W - T.x, y: q.y * H - T.y });
    const along = (q) => { const d = rel(q); return (d.x * u.x + d.y * u.y) / Ld; };
    const across = (q) => { const d = rel(q); return (d.x * v.x + d.y * v.y) / Ld; };
    const cut = along(fit.c), free = along(fit.f);
    const cen = (across(fit.l) + across(fit.r)) / 2;
    const width = Math.hypot((fit.r.x - fit.l.x) * W, (fit.r.y - fit.l.y) * H) * 1.02;
    const kw = width / e.w;
    const len = free - cut;
    if (!(len > 0.35 && len < 1.3 && cut > -1.0 && cut < 0.1 && Math.abs(cen) < 0.45 && kw > 0.6 && kw < 1.6)) return null;
    return { cut, free, cen, kw };
  });
}
