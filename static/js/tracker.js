// Hand tracking for the try-on.
//
// Detection runs in a Web Worker (MediaPipe Tasks, GPU) on a downscaled copy of
// each camera frame, so the page never waits for it. Landmarks are smoothed (One
// Euro filter) and can be asked for at any time: between two detections they are
// interpolated, past the latest one projected forward by their velocity. The
// camera view is shown slightly delayed (see displayDelayMs) so that almost every
// frame falls between two detections and the nails stay glued to the fingers.
// Live video normally goes further (see flow.js): optical flow follows the hand
// on every camera frame, so the newest frame is shown with no delay and each
// detection only corrects the flow's drift.
// If workers are not usable, the same API runs detection on the main thread instead.

import { HandFlow } from './flow.js';

const VENDOR = new URL('../vendor/', import.meta.url).href;
const CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35';
const MODEL_CDN = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task';
// Long side of the frame given to the detector. The landmark model crops the hand
// out of this frame, so a hand held a little away from the camera is only a few
// dozen pixels at 480 and its landmarks get coarse; 640 keeps them precise.
const DETECT_DIM = 640;
const MAX_LEAD = 0.06;       // max seconds of motion prediction (more overshoots and nails slide off)
const LOST_FADE = 0.25;      // seconds to fade out a hand that stopped being detected

// tip, distal joint, knuckle joints (for curl), per-finger nail-width factor `k`
// and nail length `nl` (fraction of the tip–DIP distance). k and nl were
// calibrated against the RoBoFlow nail outlines of the bundled sample photos:
// the real nail is centred on the tip landmark (cuticle ≈ 0.33 behind it, free
// edge ≈ 0.32 past it), not behind it.
// `nr` is the nail plate's width as a fraction of the finger's visible width
// across the nail bed (used when the finger edges are measured from the frame).
export const FINGERS = [
  { tip: 4, dip: 3, pip: 2, mcp: 1, k: 0.83, nl: 0.66, nr: 0.8 },      // thumb
  { tip: 8, dip: 7, pip: 6, mcp: 5, k: 0.67, nl: 0.67, nr: 0.76 },     // index
  { tip: 12, dip: 11, pip: 10, mcp: 9, k: 0.76, nl: 0.67, nr: 0.77 },  // middle
  { tip: 16, dip: 15, pip: 14, mcp: 13, k: 0.71, nl: 0.66, nr: 0.76 }, // ring
  { tip: 20, dip: 19, pip: 18, mcp: 17, k: 0.57, nl: 0.58, nr: 0.74 }, // pinky
];
const CUTICLE_BACK = 0.34;   // cuticle sits this far (× tip–DIP length) behind the tip landmark
const TIP_END = 0.32;        // ...when the finger ends this far past it (median over measured nail outlines)
const clamp01 = (v) => Math.max(0, Math.min(1, v));

// ---------------------------------------------------------------- One Euro filter

class LowPass {
  constructor() { this.y = null; }
  filter(x, a) { this.y = this.y === null ? x : a * x + (1 - a) * this.y; return this.y; }
}
const alpha = (cutoff, dt) => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));

class OneEuro {
  constructor(minCutoff, beta, dCutoff = 1.0) {
    this.init(minCutoff, beta, dCutoff);
  }
  init(minCutoff, beta, dCutoff) {
    Object.assign(this, { minCutoff, beta, dCutoff });
    this.x = new LowPass(); this.dx = new LowPass(); this.lastT = null;
  }
  filter(v, t) {
    const dt = this.lastT === null ? 1 / 30 : Math.max(1e-3, t - this.lastT);
    const prev = this.x.y;
    const dv = prev === null ? 0 : (v - prev) / dt;
    const edv = this.dx.filter(dv, alpha(this.dCutoff, dt));
    const cutoff = this.minCutoff + this.beta * Math.abs(edv);
    this.lastT = t;
    return this.x.filter(v, alpha(cutoff, dt));
  }
}

class HandSmoother {
  constructor(out = false) {
    // Detections (~10-30/s): steady when still. Output (every camera frame, after
    // optical flow): only a light touch, and the speed estimate reacts within a
    // frame or two (dCutoff 4) so the filter opens up as soon as the hand moves
    // instead of trailing it for the first part of every movement.
    this.f = Array.from({ length: 21 * 3 }, (_, i) => (i % 3 === 2
      ? new OneEuro(0.8, 1.5)
      : out ? new OneEuro(4.0, 40, 4.0) : new OneEuro(1.2, 20)));
  }
  apply(lms, t) {
    return lms.map((p, i) => ({
      x: this.f[i * 3].filter(p.x, t),
      y: this.f[i * 3 + 1].filter(p.y, t),
      z: this.f[i * 3 + 2].filter(p.z, t),
    }));
  }
}

/**
 * Smoothing, motion prediction, and fade in/out, for up to two hands.
 *
 * Detections are matched to existing tracks by where the hand is (palm centre
 * and size), not by MediaPipe's Left/Right label: that label flickers and two
 * hands can both be called "Right", which would make nails jump between hands.
 */
// A hand counts as lost after this many detections in a row missed it, not
// after a fixed time: phones may detect only 3-5 times a second, and a time
// limit made their hands (and nails) blink out between detections.
const MISS_LOST = 2;
const STALE = 1.5;           // seconds without any result for a hand (detector stalled): fade it anyway
const FADE_IN = 0.12;        // seconds for a newly found hand's nails to fade in
const palmOf = (lms) => {
  const ids = [0, 5, 9, 13, 17];
  const c = ids.reduce((s, i) => ({ x: s.x + lms[i].x / 5, y: s.y + lms[i].y / 5 }), { x: 0, y: 0 });
  const size = Math.hypot(lms[0].x - lms[9].x, lms[0].y - lms[9].y) || 0.05;
  return { c, size };
};

// A detection's correction of the flow is eased in per point: small differences
// are mostly detector noise and fade in slowly (no jitter); large ones mean the
// flow drifted, and are taken almost at once (no visible "swimming" back).
const CORR_SLOW = 0.12, CORR_FAST = 0.03;   // seconds
const FUSE_MIN = 0.25;        // share of a small detection difference taken at once (see update)
const corrTau = (off, size) => CORR_SLOW + (CORR_FAST - CORR_SLOW) * smoothstep(0.02, 0.1, off / size);
const corrK = (c, now, i) => (c ? Math.exp(-(now - c.t) / c.tau[i]) : 0);

class HandFilter {
  constructor(flow = null) { this.tracks = new Map(); this.nextId = 1; this.flow = flow; }
  reset() { this.tracks.clear(); }

  /** A new camera frame (time t) is in the flow tracker: carry every hand onto it. */
  onFrame(t) {
    for (const tr of this.tracks.values()) {
      if (!tr.flowPts || tr.flowT === t) continue;
      tr.flowPts = this.flow.advance(tr.flowPts, tr.flowT);
      tr.flowT = tr.flowPts ? t : null;
    }
  }

  update(rawHands, t) {
    // Greedy nearest matching between detections and live tracks.
    const pairs = [];
    const dets = rawHands.map((h) => ({ h, p: palmOf(h.lms) }));
    dets.forEach((d, di) => {
      for (const [key, tr] of this.tracks) {
        if (tr.lostT != null && t - tr.lostT > LOST_FADE) continue;
        const dist = Math.hypot(d.p.c.x - tr.palm.c.x, d.p.c.y - tr.palm.c.y);
        if (dist < Math.max(d.p.size, tr.palm.size) * 1.6) pairs.push({ dist, di, key });
      }
    });
    pairs.sort((a, b) => a.dist - b.dist);
    const usedD = new Set(), usedK = new Set(), assign = new Map();
    for (const { di, key } of pairs) {
      if (usedD.has(di) || usedK.has(key)) continue;
      usedD.add(di); usedK.add(key); assign.set(di, key);
    }

    dets.forEach(({ h, p }, di) => {
      let key = assign.get(di), tr = key && this.tracks.get(key);
      if (!tr) {
        key = `hand${this.nextId++}`;
        tr = { smoother: new HandSmoother(), lms: null, vel: null, t: 0, seen: 0, born: t, votes: 0, label: h.label };
        this.tracks.set(key, tr);
        usedK.add(key);
      }
      // Handedness with hysteresis: a few frames of agreement are needed to flip it.
      tr.votes = Math.max(-4, Math.min(4, tr.votes + (h.label === tr.label ? 1 : -1)));
      if (tr.votes <= -2) { tr.label = h.label; tr.votes = 2; }

      const sm = tr.smoother.apply(h.lms, t);
      if (tr.lms && t > tr.t) {
        const dt = t - tr.t;
        tr.vel = sm.map((q, i) => {
          const vx = (q.x - tr.lms[i].x) / dt, vy = (q.y - tr.lms[i].y) / dt;
          const old = tr.vel?.[i];
          const nx = old ? old.x * 0.5 + vx * 0.5 : vx, ny = old ? old.y * 0.5 + vy * 0.5 : vy;
          const m = Math.hypot(nx, ny), cap = 3;         // ignore absurd jumps
          return m > cap ? { x: nx / m * cap, y: ny / m * cap } : { x: nx, y: ny };
        });
      }
      // Keep the previous detection: frames shown between the two are interpolated.
      tr.prev = tr.lms && t > tr.t ? { lms: tr.lms, t: tr.t } : tr.prev;
      Object.assign(tr, { lms: sm, t, seen: t, score: h.score, palm: p, misses: 0, lostT: null });
      // Carry this detection (made on an older frame) forward to the newest
      // frame by optical flow; ease out the jump from where the flow had the hand.
      // The raw landmarks are followed, not the smoothed ones: smoothing at the
      // detection rate made this anchor trail a moving hand by up to ~100 ms. The
      // output is smoothed once per camera frame instead (see at()).
      const fl = this.flow?.follow(h.lms.map((q, i) => ({ x: q.x, y: q.y, z: sm[i].z })), t);
      const now = this.flow?.latestT;
      if (fl) {
        if (tr.flowPts && tr.flowT === now) {
          // Fuse instead of replacing: the flow already carries the hand's motion,
          // so a detection that differs by a little (detector noise) only nudges
          // each point, while a big difference (flow drift, a finger bending) is
          // taken in full. Noise is filtered without any lag behind the motion.
          const c = tr.corr;
          const shown = tr.flowPts.map((q, i) => {
            const k = corrK(c, now, i);
            return { x: q.x + (c ? c.d[i].x * k : 0), y: q.y + (c ? c.d[i].y * k : 0) };
          });
          const target = fl.map((q, i) => {
            const dx = q.x - shown[i].x, dy = q.y - shown[i].y;
            const g = FUSE_MIN + (1 - FUSE_MIN) * smoothstep(0.03, 0.12, Math.hypot(dx, dy) / p.size);
            return { x: shown[i].x + dx * g, y: shown[i].y + dy * g, z: q.z };
          });
          // The step from what is shown to the new estimate is eased in, not jumped.
          const d = shown.map((s, i) => ({ x: s.x - target[i].x, y: s.y - target[i].y }));
          tr.corr = { t: now, d, tau: d.map((o) => corrTau(Math.hypot(o.x, o.y), p.size)) };
          tr.flowPts = target; tr.flowT = now;
        } else { tr.corr = null; tr.flowPts = fl; tr.flowT = now; }
      } else { tr.flowPts = null; tr.corr = null; }
    });
    for (const [key, tr] of this.tracks) {
      if (usedK.has(key) || t <= tr.t) continue;
      tr.misses = (tr.misses || 0) + 1;
      if (tr.misses >= MISS_LOST && tr.lostT == null) tr.lostT = t;
      if (tr.lostT != null && t - tr.lostT > LOST_FADE) this.tracks.delete(key);
    }
  }

  /** Light per-frame smoothing of a hand's shown landmarks (once per frame time). */
  smoothOut(tr, lms, now) {
    if (tr.outT === now && tr.outLms) return tr.outLms;
    // Fresh filter after a gap (flow lost for a while) so it never slides in from an old place.
    if (!tr.out || now < tr.outT || now - tr.outT > 0.15) tr.out = new HandSmoother(true);
    tr.outLms = tr.out.apply(lms, now);
    tr.outT = now;
    return tr.outLms;
  }

  /** Hands as they should look at time `now` (seconds). */
  at(now) {
    const out = [];
    for (const [key, tr] of this.tracks) {
      if (!tr.lms) continue;
      const stale = now - tr.seen > STALE;
      const lost = tr.lostT != null || stale;
      const fadeOut = Math.min(
        tr.lostT != null ? clamp01(1 - (now - tr.lostT) / LOST_FADE) : 1,
        stale ? clamp01(1 - (now - tr.seen - STALE) / LOST_FADE) : 1);
      const fadeIn = clamp01((now - tr.born) / FADE_IN);
      const fade = fadeOut * (fadeIn * fadeIn * (3 - 2 * fadeIn));
      if (fade <= 0) continue;
      let lms = tr.lms;
      const pv = tr.prev;
      if (tr.flowPts && Math.abs(now - tr.flowT) < 1e-4) {
        // Optical flow has the hand on exactly this frame.
        lms = tr.flowPts.map((q, i) => {
          const k = corrK(tr.corr, now, i);
          return k > 0.01 ? { x: q.x + tr.corr.d[i].x * k, y: q.y + tr.corr.d[i].y * k, z: q.z } : q;
        });
        lms = this.smoothOut(tr, lms, now);
      } else if (pv && now < tr.t && now > pv.t - 0.05 && tr.t - pv.t < 0.5) {
        // Between the last two detections: interpolate (exact for steady motion).
        const a = clamp01((now - pv.t) / (tr.t - pv.t));
        lms = tr.lms.map((q, i) => {
          const o = pv.lms[i];
          return { x: o.x + (q.x - o.x) * a, y: o.y + (q.y - o.y) * a, z: o.z + (q.z - o.z) * a };
        });
      } else {
        // Past the latest detection: predict forward a little; a hand that has not
        // been seen for a while is held still instead of drifting off.
        const lead = lost ? 0 : Math.min(MAX_LEAD, Math.max(0, now - tr.t));
        if (tr.vel && lead > 0) lms = tr.lms.map((q, i) => ({ x: q.x + tr.vel[i].x * lead, y: q.y + tr.vel[i].y * lead, z: q.z }));
      }
      out.push({ key, label: tr.label, lms, fade });
    }
    return out;
  }
}

// ---------------------------------------------------------------- detection backends

function packResult(res) {
  const handed = res.handedness || res.handednesses || [];
  return (res.landmarks || []).map((lms, i) => ({
    label: handed[i]?.[0]?.categoryName || 'Hand',
    score: handed[i]?.[0]?.score ?? 1,
    lms,
  }));
}

async function loadVision() {
  try {
    const mod = await import(VENDOR + 'mediapipe/vision_bundle.js');
    const head = await fetch(VENDOR + 'models/hand_landmarker.task', { method: 'HEAD' });
    if (!head.ok) throw new Error('local model missing');
    return { mod, wasm: VENDOR + 'mediapipe/wasm', model: VENDOR + 'models/hand_landmarker.task' };
  } catch (e) {
    console.warn('Local MediaPipe files unavailable, using CDN', e);
    const mod = await import(CDN + '/vision_bundle.mjs');
    return { mod, wasm: CDN + '/wasm', model: MODEL_CDN };
  }
}

/** Runs MediaPipe in a module worker. */
class WorkerBackend {
  async init() {
    this.worker = new Worker(new URL('./hand-worker.js', import.meta.url), { type: 'module' });
    this.waiting = new Map();
    this.seq = 0;
    this.onVideoResult = null;
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('worker init timed out')), 30000);
      this.worker.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'ready') { clearTimeout(timer); this.delegate = m.delegate; resolve(); return; }
        if (m.type === 'error' && m.id === undefined) { clearTimeout(timer); reject(new Error(m.message)); return; }
        const w = this.waiting.get(m.id);
        if (!w) return;
        this.waiting.delete(m.id);
        if (m.type === 'error') w.reject(new Error(m.message)); else w.resolve(m);
      };
      this.worker.onerror = (e) => { clearTimeout(timer); reject(new Error(e.message || 'worker failed')); };
    });
    const prefer = /^(CPU|GPU)$/.test(this.prefer || '') ? this.prefer : 'GPU';
    this.worker.postMessage({ type: 'init', vendor: VENDOR, cdn: CDN, modelCdn: MODEL_CDN, prefer });
    await ready;
  }
  send(type, bitmap, t) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.worker.postMessage({ type, id, bitmap, t }, [bitmap]);
    });
  }
  async detectVideo(bitmap, t) { return (await this.send('video', bitmap, t)).hands; }
  async detectImage(bitmap) { return (await this.send('image', bitmap)).hands; }
}

/** Fallback: MediaPipe on the main thread. */
class MainThreadBackend {
  async init() {
    const v = await loadVision();
    const { FilesetResolver, HandLandmarker } = v.mod;
    const fileset = await FilesetResolver.forVisionTasks(v.wasm);
    const opts = (delegate) => ({
      baseOptions: { modelAssetPath: v.model, delegate },
      runningMode: 'VIDEO', numHands: 2,
      minHandDetectionConfidence: 0.55, minHandPresenceConfidence: 0.55, minTrackingConfidence: 0.5,
    });
    try { this.lm = await HandLandmarker.createFromOptions(fileset, opts('GPU')); this.delegate = 'GPU'; }
    catch { this.lm = await HandLandmarker.createFromOptions(fileset, opts('CPU')); this.delegate = 'CPU'; }
    this.mode = 'VIDEO';
  }
  async setMode(m) {
    if (this.mode === m) return;
    const img = m === 'IMAGE';
    await this.lm.setOptions({
      runningMode: m, numHands: 2,
      minHandDetectionConfidence: img ? 0.35 : 0.55, minHandPresenceConfidence: img ? 0.35 : 0.55,
    });
    this.mode = m;
  }
  async detectVideo(bitmap, t) {
    await this.setMode('VIDEO');
    const r = packResult(this.lm.detectForVideo(bitmap, t)); bitmap.close(); return r;
  }
  async detectImage(bitmap) {
    await this.setMode('IMAGE');
    const r = packResult(this.lm.detect(bitmap)); bitmap.close(); return r;
  }
}

// ---------------------------------------------------------------- public tracker

export class HandTracker {
  constructor() {
    // Optical flow between detections (?flow=0 turns it off, for comparison).
    this.flow = new URLSearchParams(location.search).get('flow') === '0' ? null : new HandFlow();
    this.filter = new HandFilter(this.flow);
    this.busy = false;
    this.backend = null;
    this.delegate = null;
    this.detectMs = 0;       // smoothed time from frame to landmarks
    this.gapMs = 0;          // smoothed time between detected frames
    this.lastFrameMs = null;
  }

  /**
   * How far behind real time the camera view should be shown so that nearly
   * every displayed frame lies between two detections (latency + one gap).
   * Capped so a slow device never shows a visibly late picture.
   */
  displayDelayMs() {
    if (!this.detectMs || this.flow) return 0;     // flow tracks the newest frame itself
    return Math.min(220, this.detectMs + (this.gapMs || this.detectMs) * 0.8);
  }

  async init(onStatus = () => {}) {
    onStatus('Loading hand tracker…');
    try {
      const b = new WorkerBackend();
      b.prefer = new URLSearchParams(location.search).get('delegate')?.toUpperCase();
      await b.init();
      this.backend = b;
      this.delegate = b.delegate + ' worker';
    } catch (e) {
      console.warn('Worker tracking unavailable, using main thread', e);
      const b = new MainThreadBackend();
      await b.init();
      this.backend = b;
      this.delegate = b.delegate;
    }
  }

  reset() { this.filter.reset(); this.flow?.reset(); this.lastFrameMs = null; }

  /**
   * Called once per camera frame. Starts a detection on this frame if the
   * detector is idle; never blocks waiting for it.
   */
  pump(video, nowMs) {
    if (!video.videoWidth) return;
    if (this.flow) { this.flow.push(video, nowMs / 1000); this.filter.onFrame(nowMs / 1000); }
    if (this.busy) return;
    this.busy = true;
    const sc = Math.min(1, DETECT_DIM / Math.max(video.videoWidth, video.videoHeight));
    const w = Math.round(video.videoWidth * sc), h = Math.round(video.videoHeight * sc);
    const t0 = performance.now();
    createImageBitmap(video, { resizeWidth: w, resizeHeight: h, resizeQuality: 'medium' })
      .then((bmp) => this.backend.detectVideo(bmp, nowMs))
      .then((hands) => {
        this.filter.update(hands, nowMs / 1000);
        const ms = performance.now() - t0;
        this.detectMs = this.detectMs ? this.detectMs * 0.8 + ms * 0.2 : ms;
        if (this.lastFrameMs !== null) {
          const gap = Math.min(500, nowMs - this.lastFrameMs);
          this.gapMs = this.gapMs ? this.gapMs * 0.8 + gap * 0.2 : gap;
        }
        this.lastFrameMs = nowMs;
      })
      .catch((e) => console.warn('detect failed', e))
      .finally(() => { this.busy = false; });
  }

  /** Smoothed, motion-predicted hands for drawing at time `nowMs`. */
  handsAt(nowMs) { return this.filter.at(nowMs / 1000); }

  /** One-off detection on a still image (no smoothing). */
  async detectImage(img) {
    const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
    const sc = Math.min(1, 1280 / Math.max(w0, h0));
    const bmp = await createImageBitmap(img, { resizeWidth: Math.round(w0 * sc), resizeHeight: Math.round(h0 * sc), resizeQuality: 'high' });
    const hands = await this.backend.detectImage(bmp);
    return hands.map((h) => ({ ...h, key: h.label }));
  }
}

// ---------------------------------------------------------------- nail placement

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const len = (v) => Math.hypot(v.x, v.y);

// 3D helpers on MediaPipe image landmarks (x, y normalised to the frame;
// z roughly in units of frame width).
const v3 = (a, b, W, H) => ({ x: (a.x - b.x) * W, y: (a.y - b.y) * H, z: (a.z - b.z) * W });
const cross3 = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const dot3 = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const norm3 = (a) => { const l = Math.hypot(a.x, a.y, a.z) || 1; return { x: a.x / l, y: a.y / l, z: a.z / l }; };
const scale3 = (a, s) => ({ x: a.x * s, y: a.y * s, z: a.z * s });
const add3 = (a, b) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const smoothstep = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };

/**
 * How tucked away each nail is, 0 (visible) .. 1 (hidden), thumb first.
 *
 * Fingers: in a fist a finger is bent sharply and its tip folds back behind its
 * own middle knuckle, so the nail faces the palm and can't be seen, whichever
 * side the fist is viewed from. A finger curled the other way, tip toward the
 * camera ("looking at my nails"), is just as bent but its tip is in front of the
 * knuckle, and its nail stays visible. (MediaPipe on the sample photos: the
 * nail-check pose curls 121-142 deg with the tip 0.33-0.77 bone lengths in front
 * of the PIP knuckle.) Inside a fist, any clearly bent finger counts as tucked
 * too, since the depth of a hidden fingertip is the least reliable landmark.
 *
 * Thumb: hidden only in a fist when its tip lies on the curled fingers and not in
 * front of them (fist seen from the back: thumb wrapped round the far side).
 * A thumbs-up keeps its nail (tip far from the fingers: 1.35 palm lengths in a
 * user's screenshot vs 0.27 for the closed fist; open-hand samples >= 0.66).
 */
export function tuckedFingers(hand, W, H) {
  const L = hand.lms;
  const curls = [], tucks = [0];
  FINGERS.forEach((f, i) => {
    if (i === 0) return;
    const base = v3(L[f.pip], L[f.mcp], W, H), tip = v3(L[f.tip], L[f.dip], W, H);
    const cos = dot3(base, tip) / ((Math.hypot(base.x, base.y, base.z) * Math.hypot(tip.x, tip.y, tip.z)) || 1);
    const curl = Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI;
    const bone = Math.hypot(base.x, base.y) || 1;
    const behind = (L[f.tip].z - L[f.pip].z) * W / bone;   // > 0: tip farther from the camera than the PIP knuckle
    curls[i] = curl;
    tucks.push(smoothstep(80, 105, curl) * smoothstep(-0.2, 0.05, behind));
  });
  const fist = (tucks[1] + tucks[2] + tucks[3] + tucks[4]) / 4;
  for (let i = 1; i < 5; i++) if (curls[i] > 70) tucks[i] = Math.max(tucks[i], smoothstep(0.4, 0.7, fist));

  const px = (i) => ({ x: L[i].x * W, y: L[i].y * H, z: L[i].z * W });
  const palm = Math.hypot(px(0).x - px(9).x, px(0).y - px(9).y) || 1;
  const T = px(4), c = [6, 10, 14, 18].reduce((s, i) => ({ x: s.x + px(i).x / 4, y: s.y + px(i).y / 4 }), { x: 0, y: 0 });
  const near = Math.hypot(T.x - c.x, T.y - c.y) / palm;             // thumb tip to the curled fingers
  const behind = (T.z - (px(6).z + px(10).z) / 2) / palm;            // > 0: thumb tip behind them
  tucks[0] = smoothstep(0.4, 0.7, fist) * (1 - smoothstep(0.45, 0.65, near)) * smoothstep(-0.15, 0, behind);
  return tucks;
}

/**
 * Direction each nail faces, per finger, as unit 3D vectors (camera looks
 * along +z, so a nail facing the camera has a negative z).
 */
export function nailNormals(hand, W, H) {
  const L = hand.lms;
  // Back-of-hand normal. On un-mirrored frames MediaPipe's label is the true
  // hand (verified on sample-images: hand.webp = back of left, hand-8.webp =
  // back of right); for a right hand (5-0)x(17-0) points out of the palm.
  const nRaw = norm3(cross3(v3(L[5], L[0], W, H), v3(L[17], L[0], W, H)));
  const back = hand.label === 'Right' ? scale3(nRaw, -1) : nRaw;
  const across = norm3(v3(L[17], L[5], W, H));              // index -> pinky knuckles
  const palmC = [0, 5, 9, 13, 17].reduce((s, i) => ({ x: s.x + L[i].x / 5, y: s.y + L[i].y / 5, z: s.z + L[i].z / 5 }), { x: 0, y: 0, z: 0 });

  return FINGERS.map((f, i) => {
    const d = norm3(v3(L[f.tip], L[f.dip], W, H));
    if (i === 0) {
      // Thumb: its nail faces away from the palm, perpendicular to the thumb tip segment.
      const away = v3(L[3], palmC, W, H);
      const perp = norm3(add3(away, scale3(d, -dot3(away, d))));
      return norm3(add3(scale3(perp, 0.65), scale3(back, 0.35)));
    }
    // Fingers bend about the knuckle axis, so the nail normal is (axis x tip
    // direction), signed to match the back of the hand for a straight finger.
    const base = norm3(v3(L[f.pip], L[f.mcp], W, H));
    const sign = dot3(cross3(across, base), back) >= 0 ? 1 : -1;
    return scale3(norm3(cross3(across, d)), sign);
  });
}

/**
 * Convert one hand (normalised landmarks) to nail placements in canvas pixels.
 * `map(p)` converts a normalised landmark to canvas pixel {x, y}; W, H are the
 * source frame size (for 3D). If `hand.fits` holds measured nail outlines
 * (photo mode), those are used for exact placement and visibility.
 * Returns [{finger, base:{x,y}, u:{x,y}, w, nailLen, alpha, cx, cy}] where u points cuticle -> tip.
 */
export function placeNails(hand, map, W = 1, H = 1) {
  const P = hand.lms.map(map);
  const palmW = len(sub(P[5], P[17]));
  const palmL = len(sub(P[0], P[9]));
  const fingerW = Math.max(palmW * 0.25, palmL * 0.2);
  const normals = nailNormals(hand, W, H);
  const tucked = tuckedFingers(hand, W, H);
  const fade = hand.fade ?? 1;

  const out = [];
  FINGERS.forEach((f, i) => {
    if (hand.hidden?.has(i)) return;
    const forced = hand.forced?.has(i);   // user tapped this finger to show its nail

    // Measured outline from nail segmentation: exact position, size and visibility.
    const fit = hand.fitted ? hand.fits?.[i] : null;
    if (hand.fitted && !fit && !forced) return;   // segmentation found no visible nail here
    if (fit) {
      const C = map(fit.c), F = map(fit.f), Lp = map(fit.l), Rp = map(fit.r);
      const d = sub(F, C), nl = len(d);
      if (nl < 2) return;
      const u = { x: d.x / nl, y: d.y / nl };
      let base = C, w = len(sub(Rp, Lp)) * 1.02;
      if (fit.join) {
        // Width and centre of the real nail where the new tip starts.
        const jl = map(fit.join.l), jr = map(fit.join.r);
        const v = { x: -u.y, y: u.x }, mid = { x: (jl.x + jr.x) / 2, y: (jl.y + jr.y) / 2 };
        const off = (mid.x - C.x) * v.x + (mid.y - C.y) * v.y;
        base = { x: C.x + v.x * off, y: C.y + v.y * off };
        w = len(sub(jr, jl)) * 1.02;
      }
      out.push({ finger: i, base, u, w, nailLen: nl * 1.02,
        alpha: fade, cx: (C.x + F.x) / 2, cy: (C.y + F.y) / 2,
        // Real nail outline: the polish follows it exactly over the nail bed.
        poly: fit.poly ? fit.poly.map(map) : null, shade: fit.shade });
      return;
    }

    const Tl = P[f.tip], D = P[f.dip];
    const d = sub(Tl, D);
    const Ld = len(d);
    if (Ld < 2) return;
    const u = { x: d.x / Ld, y: d.y / Ld }, v = { x: -u.y, y: u.x };
    // facing: 1 = nail faces the camera, 0 = side-on, <0 = facing away.
    const nm = normals[i];
    const facing = -nm.z;
    // A real nail is either visible or hidden behind the finger; a half-transparent
    // "ghost" nail never looks real, so the visible/hidden ramp is kept short.
    // The 3D facing estimate is noisy (especially on webcams), so the cut-off is
    // lenient: only nails clearly turned away are hidden.
    const alpha = forced ? fade : clamp01((facing + 0.25) / 0.12) * fade;
    const tuck = forced ? 0 : tucked[i];       // curled into a fist (see tuckedFingers)
    const turn = 0.6 + 0.4 * clamp01(Math.abs(facing) * 1.3);   // nails turned sideways look narrower

    // Live calibration (live-calib.js): this nail's real cuticle, free edge,
    // centre line and width were measured once on this finger; place it from
    // that fixed fit rather than estimating it again every frame.
    const cal = hand.cal?.[i];
    if (cal) {
      const Ls = hand.lms, ts = { x: Ls[f.tip].x * W, y: Ls[f.tip].y * H };
      const ds = { x: Ls[f.dip].x * W, y: Ls[f.dip].y * H };
      const ls = Math.hypot(ts.x - ds.x, ts.y - ds.y) || 1;
      const us = { x: (ts.x - ds.x) / ls, y: (ts.y - ds.y) / ls }, vs = { x: -us.y, y: us.x };
      const at = (a) => map({ x: (ts.x + (us.x * a + vs.x * cal.cen) * ls) / W, y: (ts.y + (us.y * a + vs.y * cal.cen) * ls) / H });
      const base = at(cal.cut), F = at(cal.free), dd = sub(F, base), nailLen = len(dd);
      if (nailLen >= 2) {
        const uc = { x: dd.x / nailLen, y: dd.y / nailLen };
        const w = fingerW * f.k * turn * cal.kw;
        out.push({ finger: i, base, u: uc, w, nailLen, alpha, facing, forced, tuck, calibrated: true, cx: (base.x + F.x) / 2, cy: (base.y + F.y) / 2 });
        return;
      }
    }

    // Real finger width and centre line, measured from the frame (live-fit.js)
    // when available; otherwise estimated from the palm.
    const m = hand.meas?.[i];
    const fingerWid = m ? m.wr * Ld : fingerW * f.k / f.nr;
    let T = m ? map(m.c) : Tl;
    // The nail sits on top of the finger, so when the finger rolls sideways the
    // nail slides toward the side it now faces instead of staying centred.
    const nxy = Math.hypot(nm.x, nm.y);
    if (nxy > 1e-3) {
      const q = map({ x: hand.lms[f.tip].x + nm.x / W, y: hand.lms[f.tip].y + nm.y / H });
      const dir = sub(q, Tl), dl = len(dir);
      if (dl > 1e-9) {
        const shift = (dir.x * v.x + dir.y * v.y) / dl * Math.min(0.8, nxy) * fingerWid * 0.5 * 0.55;
        T = { x: T.x + v.x * shift, y: T.y + v.y * shift };
      }
    }
    const w = fingerWid * f.nr * turn;
    // The nail plate is roughly centred on the tip landmark; where the real
    // fingertip end was found in the frame, the nail is slid along the finger
    // so its free edge sits there (see fingertipEnd in live-fit.js).
    const nailLen = Ld * f.nl;
    const back = m?.end != null ? CUTICLE_BACK - 0.8 * (m.end - TIP_END) : CUTICLE_BACK;
    const base = { x: T.x - u.x * Ld * back, y: T.y - u.y * Ld * back };
    out.push({ finger: i, base, u, w, nailLen, alpha, facing, forced, tuck, cx: base.x + u.x * nailLen * 0.5, cy: base.y + u.y * nailLen * 0.5 });
  });
  return out;
}

/**
 * Clean up a segmentation polygon (pixel-stepped, jagged) into a smooth outline,
 * grown very slightly so the polish reaches right to the nail's edge.
 * Returns normalised points.
 */
function smoothOutline(pts, c, W, H) {
  const dec = [];
  for (const [x, y] of pts) {
    const last = dec[dec.length - 1];
    if (!last || Math.hypot(x - last[0], y - last[1]) >= 2.5) dec.push([x, y]);
  }
  if (dec.length < 6) return null;
  let cur = dec;
  for (let pass = 0; pass < 3; pass++) {
    const n = cur.length;
    cur = cur.map((p, i) => {
      const a = cur[(i - 1 + n) % n], b = cur[(i + 1) % n];
      return [(a[0] + 2 * p[0] + b[0]) / 4, (a[1] + 2 * p[1] + b[1]) / 4];
    });
  }
  const grow = 1.025;
  return cur.map(([x, y]) => ({ x: (c.x + (x - c.x) * grow) / W, y: (c.y + (y - c.y) * grow) / H }));
}

/** Fraction of the real nail's length where the chosen shape / extension takes over. */
export const JOIN = 0.62;

/**
 * The nail's own long axis (principal axis of its outline), pointed the same way
 * as the finger. Fingertip landmarks are only a rough guide to which way a nail
 * points; the outline is exact. Nails seen nearly end-on are not clearly
 * elongated, so for those the finger direction is kept.
 */
function nailAxis(pts, c, fingerU) {
  let sxx = 0, syy = 0, sxy = 0;
  for (const [x, y] of pts) { const dx = x - c.x, dy = y - c.y; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
  const tr = sxx + syy, det = sxx * syy - sxy * sxy;
  const disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
  const l1 = tr / 2 + disc, l2 = Math.max(1e-6, tr / 2 - disc);
  let e = Math.abs(sxy) > 1e-9 ? { x: l1 - syy, y: sxy } : (sxx >= syy ? { x: 1, y: 0 } : { x: 0, y: 1 });
  const el = len(e) || 1;
  e = { x: e.x / el, y: e.y / el };
  if (e.x * fingerU.x + e.y * fingerU.y < 0) e = { x: -e.x, y: -e.y };
  const ratio = Math.sqrt(l1 / l2);
  // Trust the outline more the more elongated it is, and never let it swing far from the finger.
  const agree = e.x * fingerU.x + e.y * fingerU.y;
  const wgt = agree < 0.7 ? 0 : clamp01((ratio - 1.15) / 0.5) * 0.75;
  const m = { x: fingerU.x * (1 - wgt) + e.x * wgt, y: fingerU.y * (1 - wgt) + e.y * wgt };
  const ml = len(m) || 1;
  return { x: m.x / ml, y: m.y / ml };
}

/**
 * Match nail outlines (pixel polygons in a W x H image) to the fingers of the
 * detected hands, and store each fit on the hand as normalised cuticle (c),
 * free edge (f), left (l) and right (r) points.
 */
export function fitNailOutlines(hands, polygons, W, H) {
  const fingers = [];
  hands.forEach((hand, hi) => {
    const L = hand.lms;
    FINGERS.forEach((f, fi) => {
      const T = { x: L[f.tip].x * W, y: L[f.tip].y * H }, D = { x: L[f.dip].x * W, y: L[f.dip].y * H };
      const d = sub(T, D), Ld = len(d) || 1;
      const u = { x: d.x / Ld, y: d.y / Ld };
      fingers.push({ hi, fi, u, Ld, expect: { x: T.x - u.x * Ld * 0.02, y: T.y - u.y * Ld * 0.02 } });
    });
  });
  const polys = polygons.filter((p) => p.length >= 3).map((pts) => {
    const c = pts.reduce((s, [x, y]) => ({ x: s.x + x / pts.length, y: s.y + y / pts.length }), { x: 0, y: 0 });
    return { pts, c };
  });
  // Greedy one-to-one matching, nearest pairs first.
  const pairs = [];
  polys.forEach((p, pi) => fingers.forEach((g, gi) => {
    const dist = len(sub(p.c, g.expect));
    if (dist < g.Ld * 1.4) pairs.push({ dist, pi, gi });
  }));
  pairs.sort((a, b) => a.dist - b.dist);
  const usedP = new Set(), usedG = new Set();
  hands.forEach((h) => { h.fits = [null, null, null, null, null]; h.fitted = false; });
  for (const { pi, gi } of pairs) {
    if (usedP.has(pi) || usedG.has(gi)) continue;
    usedP.add(pi); usedG.add(gi);
    const { pts, c } = polys[pi], g = fingers[gi];
    const u = nailAxis(pts, c, g.u);
    const v = { x: -u.y, y: u.x };
    const as = [], bs = [];
    for (const [x, y] of pts) { const q = { x: x - c.x, y: y - c.y }; as.push(q.x * u.x + q.y * u.y); bs.push(q.x * v.x + q.y * v.y); }
    const pairsAB = as.map((a, i) => [a, bs[i]]);
    as.sort((a, b) => a - b); bs.sort((a, b) => a - b);
    const pct = (arr, p) => arr[Math.min(arr.length - 1, Math.max(0, Math.round(p * (arr.length - 1))))];
    const a0 = pct(as, 0.01), a1 = pct(as, 0.99), b0 = pct(bs, 0.03), b1 = pct(bs, 0.97), bm = (b0 + b1) / 2, am = (a0 + a1) / 2;
    const at = (a, b) => ({ x: (c.x + u.x * a + v.x * b) / W, y: (c.y + u.y * a + v.y * b) / H });
    const hand = hands[g.hi];
    // Cross-section where the extension takes over from the real nail (see JOIN),
    // so the new tip continues the nail's sides without a step.
    const aj = a0 + JOIN * (a1 - a0);
    let jb0 = Infinity, jb1 = -Infinity;
    pairsAB.forEach(([pa, pb], k) => {
      const [qa, qb] = pairsAB[(k + 1) % pairsAB.length];
      if ((pa - aj) * (qa - aj) > 0 || pa === qa) return;
      const b = pb + (qb - pb) * (aj - pa) / (qa - pa);
      jb0 = Math.min(jb0, b); jb1 = Math.max(jb1, b);
    });
    const join = jb1 - jb0 > 0.5 * (b1 - b0) ? { l: at(aj, jb0), r: at(aj, jb1) } : null;
    hand.fits[g.fi] = { c: at(a0, bm), f: at(a1, bm), l: at(am, b0), r: at(am, b1), join, poly: smoothOutline(pts, c, W, H) };
    hand.fitted = true;
  }
  return usedP.size;
}
