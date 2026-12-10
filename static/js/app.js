import { DESIGNS, CATEGORIES, SHAPES, LENGTHS, EXTENSION_TYPES, EXTENSION_PRESETS } from './catalog.js';
import { TextureCache, drawNailPreview } from './nail-render.js';
import { HandTracker, placeNails, fitNailOutlines, FINGERS, JOIN } from './tracker.js';
import { FrameSampler, measureHands, liveShade } from './live-fit.js';
import { LiveCalibrator } from './live-calib.js';

const $ = (id) => document.getElementById(id);
// iPadOS reports itself as a Mac; tell it apart by its touch screen.
const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
// Phones: a slightly lower drawing resolution leaves GPU time for hand tracking.
const DPR = Math.min(isMobile ? 1.5 : 2, window.devicePixelRatio || 1);
// ?debug=1 shows frame rate and tracking speed in the status pill.
const DEBUG = new URLSearchParams(location.search).has('debug');
const narrow = () => window.matchMedia('(max-width: 860px)').matches;

// ---------------------------------------------------------------- state

const designById = new Map(DESIGNS.map((d) => [d.id, d]));
let saved = {};
try { saved = JSON.parse(localStorage.getItem('nailStudio') || '{}'); } catch { /* ignore */ }

const state = {
  design: designById.get(saved.design) || DESIGNS.find((d) => d.art === 'frenchClassic') || DESIGNS[0],
  shape: SHAPES.find((s) => s.id === saved.shape) || SHAPES.find((s) => s.id === 'almond'),
  length: LENGTHS.find((l) => l.id === saved.length) || LENGTHS.find((l) => l.id === 'medium'),
  extType: EXTENSION_TYPES.find((t) => t.id === saved.extType) || EXTENSION_TYPES.find((t) => t.id === 'gelx'),
  opacity: typeof saved.opacity === 'number' ? saved.opacity : 0.95,
  cat: 'all',
  query: '',
  extFilter: 'all',
  mode: 'home',          // home | camera | photo
  facing: isMobile ? 'environment' : 'user',
  compare: false,
};

function save() {
  localStorage.setItem('nailStudio', JSON.stringify({
    design: state.design.id, shape: state.shape.id, length: state.length.id,
    extType: state.extType.id, opacity: state.opacity,
  }));
}

// ---------------------------------------------------------------- stage

const stageWrap = $('stageWrap');
const stage = $('stage');
const sctx = stage.getContext('2d', { alpha: false });
const video = $('video');
const cache = new TextureCache(160);

let tracker = null;
let trackerPromise = null;
let stream = null;
let mirror = false;
let loopToken = 0;
let photo = null;          // {img, hands}
let renderQueued = false;

function resizeStage() {
  const r = stageWrap.getBoundingClientRect();
  const w = Math.max(1, Math.round(r.width * DPR)), h = Math.max(1, Math.round(r.height * DPR));
  if (stage.width !== w || stage.height !== h) { stage.width = w; stage.height = h; }
  requestRender();
}
new ResizeObserver(resizeStage).observe(stageWrap);

function requestRender() {
  if (state.mode !== 'photo' || renderQueued) return;   // camera mode renders every video frame anyway
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderPhoto(); });
}

// ---- lighting: a tiny copy of the frame tells us how bright each fingertip is,
// so polish in a dim photo is dimmed too instead of glowing.
const lightCv = document.createElement('canvas');
const lctx = lightCv.getContext('2d', { willReadFrequently: true });
let lightData = null;
const LIGHT_REF = 0.62;                 // luminance of well-lit skin
const fingerLight = new Map();          // smoothed brightness per finger (live mode)

function sampleLight(src, sw, sh) {
  const w = 96, h = Math.max(1, Math.round(96 * sh / sw));
  if (lightCv.width !== w || lightCv.height !== h) { lightCv.width = w; lightCv.height = h; }
  try {
    lctx.drawImage(src, 0, 0, w, h);
    lightData = { d: lctx.getImageData(0, 0, w, h).data, w, h };
  } catch { lightData = null; }
}
/**
 * Colour of the scene light, estimated from the brightest pixels (white-patch),
 * as a multiply colour for the polish: warm room light warms the nails, etc.
 * Quantised so the texture cache isn't flooded.
 */
let sceneTint = null;
function estimateTint() {
  if (!lightData) return null;
  const { d } = lightData, n = d.length / 4;
  const lum = new Float32Array(n);
  for (let i = 0; i < n; i++) lum[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2];
  const sorted = Float32Array.from(lum).sort();
  const cut = sorted[Math.floor(n * 0.9)];
  let r = 0, g = 0, b = 0, k = 0;
  for (let i = 0; i < n; i++) {
    if (lum[i] < cut || lum[i] > 252) continue;           // skip clipped highlights
    r += d[i * 4]; g += d[i * 4 + 1]; b += d[i * 4 + 2]; k++;
  }
  if (!k) return null;
  const m = (r + g + b) / (3 * k);
  const gain = [r / k / m, g / k / m, b / k / m].map((v) => 1 + 0.5 * (Math.max(0.88, Math.min(1.12, v)) - 1));
  const mx = Math.max(...gain);
  return gain.map((v) => v / mx);
}
function updateTint(live) {
  const t = estimateTint();
  if (!t) return;
  sceneTint = live && sceneTint ? sceneTint.map((v, i) => v * 0.9 + t[i] * 0.1) : t;
}
const tintCss = () => {
  if (!sceneTint) return '';
  const q = sceneTint.map((v) => Math.round(Math.round(v * 64) / 64 * 255));
  return q.every((v) => v >= 254) ? '' : `rgb(${q[0]},${q[1]},${q[2]})`;
};

function lumAt(nx, ny) {
  if (!lightData) return LIGHT_REF;
  const { d, w, h } = lightData;
  const cx = Math.round(nx * (w - 1)), cy = Math.round(ny * (h - 1));
  let sum = 0, n = 0;
  for (let y = cy - 1; y <= cy + 1; y++) for (let x = cx - 1; x <= cx + 1; x++) {
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    const i = (y * w + x) * 4;
    sum += (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255; n++;
  }
  return n ? sum / n : LIGHT_REF;
}

let lastView = null;   // mapping of the last rendered frame (for taps in photo mode)
let frameNo = 0;
let freshFrame = true;  // this frame's pixels were sampled for nail fitting

/** Draw a source (video or image) to the stage and paint nails on the given hands. */
function renderFrame(src, sw, sh, fit, mirrored, hands, live = false) {
  const cw = stage.width, ch = stage.height;
  const s = fit === 'cover' ? Math.max(cw / sw, ch / sh) : Math.min(cw / sw, ch / sh);
  const dw = sw * s, dh = sh * s, ox = (cw - dw) / 2, oy = (ch - dh) / 2;

  sctx.setTransform(1, 0, 0, 1, 0, 0);
  sctx.globalAlpha = 1;
  if (fit === 'contain') { sctx.fillStyle = '#000'; sctx.fillRect(0, 0, cw, ch); }
  if (mirrored) sctx.setTransform(-1, 0, 0, 1, cw, 0);
  sctx.drawImage(src, ox, oy, dw, dh);
  sctx.setTransform(1, 0, 0, 1, 0, 0);

  const map = (p) => ({ x: mirrored ? cw - (ox + p.x * dw) : ox + p.x * dw, y: oy + p.y * dh });
  const unmap = (x, y) => ({ x: ((mirrored ? cw - x : x) - ox) / dw, y: (y - oy) / dh });
  lastView = { map, unmap, sw, sh };
  if (state.compare) return;

  // Reading pixels back from the GPU stalls it (and the hand tracker shares the
  // GPU), so live mode does all its reads together on one frame in four: scene
  // light, and each real finger's width / centre line plus the frame for nail
  // shading. In between, the smoothed finger fit and shading are reused,
  // re-anchored to the landmarks.
  freshFrame = !live || frameNo++ % 4 === 0 || !sampler.data;
  if (freshFrame) {
    sampleLight(src, sw, sh);
    if (!live || frameNo % 16 === 1) updateTint(live);
    sampler.capture(src, sw, sh, hands, live ? 320 : 640);
  }
  measureHands(sampler, hands, live, freshFrame);
  drawNails(hands, map, unmap, sw, sh, live, s);
}

// Nails are drawn on their own layer first, then given the camera's look
// (sensor grain, optical softness, contact shadow) and composited in one go.
const layer = document.createElement('canvas');
const yctx = layer.getContext('2d');
const sampler = new FrameSampler();
let grainPattern = null;
function grain() {
  if (grainPattern) return grainPattern;
  const cv = document.createElement('canvas');
  cv.width = cv.height = 128;
  const c = cv.getContext('2d');
  const img = c.createImageData(128, 128);
  const rnd = Math.random;
  for (let i = 0; i < img.data.length; i += 4) {
    const v = rnd() < 0.5 ? 0 : 255;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    img.data[i + 3] = Math.round(Math.abs(rnd() + rnd() - 1) * 16);   // triangular noise, subtle
  }
  c.putImageData(img, 0, 0);
  grainPattern = yctx.createPattern(cv, 'repeat');
  return grainPattern;
}

function polyPath(pts) {
  const p = new Path2D();
  p.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) p.lineTo(pts[i].x, pts[i].y);
  p.closePath();
  return p;
}

// Layer for the photo's own nail shading (see buildNailShading).
const shadeCv = document.createElement('canvas');
const hctx = shadeCv.getContext('2d');

/** Union of the real nail outline (nail bed) and everything past `lineAt` along u (free edge / tip). */
/** Everything past `lineAt` along the nail axis (the part of a nail that sticks out beyond the fingertip). */
function beyondClip(n, lineAt) {
  const v = { x: -n.u.y, y: n.u.x }, BIG = 1e4;
  const L = { x: n.base.x + n.u.x * lineAt, y: n.base.y + n.u.y * lineAt };
  const p = new Path2D();
  p.moveTo(L.x - v.x * BIG, L.y - v.y * BIG);
  p.lineTo(L.x + v.x * BIG, L.y + v.y * BIG);
  p.lineTo(L.x + v.x * BIG + n.u.x * BIG, L.y + v.y * BIG + n.u.y * BIG);
  p.lineTo(L.x - v.x * BIG + n.u.x * BIG, L.y - v.y * BIG + n.u.y * BIG);
  p.closePath();
  return p;
}

function fitClip(n, lineAt) {
  const p = new Path2D();
  const area = (pts) => pts.reduce((s, a, i) => { const b = pts[(i + 1) % pts.length]; return s + a.x * b.y - b.x * a.y; }, 0);
  const v = { x: -n.u.y, y: n.u.x }, BIG = 1e4;
  const L = { x: n.base.x + n.u.x * lineAt, y: n.base.y + n.u.y * lineAt };
  let quad = [
    { x: L.x - v.x * BIG, y: L.y - v.y * BIG }, { x: L.x + v.x * BIG, y: L.y + v.y * BIG },
    { x: L.x + v.x * BIG + n.u.x * BIG, y: L.y + v.y * BIG + n.u.y * BIG },
    { x: L.x - v.x * BIG + n.u.x * BIG, y: L.y - v.y * BIG + n.u.y * BIG },
  ];
  // Same winding for both sub-paths so the non-zero rule gives their union.
  if (Math.sign(area(quad)) !== Math.sign(area(n.poly))) quad = quad.reverse();
  for (const pts of [n.poly, quad]) {
    p.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) p.lineTo(pts[i].x, pts[i].y);
    p.closePath();
  }
  return p;
}

// Live mode: nail size and visibility come from noisy per-frame estimates
// (finger width, 3D facing), which makes nails "breathe" and flicker. Position
// is already filtered in the tracker; here width, length and opacity are eased
// so the nail stays glued to the finger at a steady size.
const nailState = new Map();
const PALM_TIP = 0.88;   // where the fingertip ends along the nail (fraction of natural nail length), seen from the palm
function steadyNail(hand, n) {
  const k = `${hand.key}:${n.finger}`, p = nailState.get(k);
  if (nailState.size > 60) nailState.clear();
  // Visibility: the webcam's 3D estimate of which way a nail faces is rough,
  // especially for fingers pointing sideways, and a half-transparent nail looks
  // washed out. Live, a nail is solid unless it clearly faces away (palm to camera).
  // When the palm faces the camera the nail is behind the finger: only the part
  // of the extension sticking out past the fingertip is visible (see palmSide).
  // Hysteresis stops a nail flipping between the two views on noisy frames.
  if (n.facing !== undefined && !n.forced) {
    n.palmSide = p?.palmSide ? n.facing < -0.35 : n.facing < -0.5;
    n.alpha = hand.fade ?? 1;
  }
  // Finger curled into a fist: its nail faces the palm and is hidden. Hysteresis
  // so a half-bent finger doesn't flicker; the alpha easing below fades it.
  const tucked = !n.forced && (p?.tucked ? n.tuck > 0.35 : n.tuck > 0.65);
  if (tucked) n.alpha = 0;
  if (p) {
    // Big real changes (finger moved closer) are followed quickly, jitter slowly.
    const rw = Math.abs(n.w - p.w) / p.w, a = rw > 0.2 ? 0.5 : 0.22;
    const L = p.nailLen + (n.nailLen - p.nailLen) * a;
    n.w = p.w + (n.w - p.w) * a;
    n.cx += n.u.x * (L - n.nailLen) * 0.5; n.cy += n.u.y * (L - n.nailLen) * 0.5;
    n.nailLen = L;
    n.alpha = p.alpha + (n.alpha - p.alpha) * 0.5;
  }
  nailState.set(k, { w: n.w, nailLen: n.nailLen, alpha: n.alpha, palmSide: !!n.palmSide, tucked });
}

function drawNails(hands, map, unmap, sw, sh, live, srcScale = 1) {
  const ext = state.length.ext;
  const cw = stage.width, ch = stage.height;
  if (layer.width !== cw || layer.height !== ch) { layer.width = cw; layer.height = ch; grainPattern = null; }
  const tint = tintCss();

  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, wSum = 0, count = 0;
  const items = [];
  for (const hand of hands) {
    for (const n of placeNails(hand, map, sw, sh)) {
      if (live) steadyNail(hand, n);
      else if (!n.poly && !n.forced && n.tuck > 0.5) continue;   // photo: finger curled into a fist
      else if (!n.poly && !n.forced && n.facing !== undefined && n.facing < -0.5) { n.palmSide = true; n.alpha = hand.fade ?? 1; }
      if (n.alpha < 0.02) continue;
      // Texture resolution follows the nail's on-screen size so it's never upscaled soft.
      const res = n.w > 96 * 2.3 ? 3 : n.w > 96 * 1.3 ? 2 : 1;
      const texOpts = { res, tint, sheer: live ? 1 : undefined, bold: live };
      const tex = cache.get(state.design, state.shape.id, ext, n.finger, state.extType, texOpts);
      const g = tex.geo;
      const lx = n.w / g.W, ly = n.nailLen / g.natY;
      const v = { x: -n.u.y, y: n.u.x };
      for (const [a, b] of [[-g.TW / 2, 0], [g.TW / 2, 0], [-g.TW / 2, g.H + 2], [g.TW / 2, g.H + 2]]) {
        const px = n.base.x + v.x * a * lx + n.u.x * b * ly, py = n.base.y + v.y * a * lx + n.u.y * b * ly;
        x0 = Math.min(x0, px); y0 = Math.min(y0, py); x1 = Math.max(x1, px); y1 = Math.max(y1, py);
      }
      wSum += n.w; count++;
      items.push({ hand, n, tex, texOpts, g, lx, ly, v });
    }
  }
  if (!items.length) return;

  const avgW = wSum / count;
  const pad = Math.ceil(avgW * 0.25 + 8);
  const bx = Math.max(0, Math.floor(x0 - pad)), by = Math.max(0, Math.floor(y0 - pad));
  const bw = Math.min(cw, Math.ceil(x1 + pad)) - bx, bh = Math.min(ch, Math.ceil(y1 + pad)) - by;
  if (bw <= 0 || bh <= 0) return;

  yctx.setTransform(1, 0, 0, 1, 0, 0);
  yctx.clearRect(bx, by, bw, bh);
  for (const { hand, n, tex: baseTex, texOpts, g, lx, ly, v } of items) {
    let tex = baseTex;
    // Match the scene brightness at this fingertip.
    const c = unmap(n.cx, n.cy);
    // Live: webcams expose for the face/room, so a dim fingertip would make the
    // polish muddy; only a gentle part of the scene's light is followed.
    let light = live
      ? Math.max(0.8, Math.min(0.96, 0.6 + 0.4 * lumAt(c.x, c.y) / LIGHT_REF))   // never brighter than the true colour
      : Math.max(0.45, Math.min(1.1, lumAt(c.x, c.y) / LIGHT_REF));
    if (live) {
      const k = `${hand.key}:${n.finger}`, prev = fingerLight.get(k);
      light = prev === undefined ? light : prev * 0.8 + light * 0.2;
      fingerLight.set(k, light);
    }
    // Cameras never record pure white or fully saturated colour on a small
    // curved surface; a touch less contrast/saturation stops the polish glowing.
    // Live (like Lenskart-style try-on): bold, clearly visible colour.
    // Photo: a touch less contrast/saturation so the polish sits in the picture.
    // Palm-side tips show the underside of the extension, which is in shade.
    if (n.palmSide) light *= 0.82;
    let filter;
    if (live) {
      // Baked into a cached texture (light in 0.04 steps): a per-frame ctx.filter
      // on every nail takes GPU time away from the hand tracker.
      const q = (Math.round(light / 0.04) * 0.04).toFixed(2);
      tex = cache.get(state.design, state.shape.id, ext, n.finger, state.extType,
        { ...texOpts, filter: `brightness(${q}) contrast(1.1) saturate(1.3)` });
      filter = 'none';
    } else {
      filter = `brightness(${light.toFixed(2)}) contrast(0.93) saturate(0.94)`;
    }
    if (n.poly && n.poly.length > 2) {
      // Underlay: a slightly wider copy started just behind the cuticle, clipped
      // to the real nail, so no sliver of bare nail shows at its corners or sides.
      yctx.save();
      yctx.clip(polyPath(n.poly));
      const back = n.nailLen * 0.08;
      yctx.setTransform(v.x * lx * 1.2, v.y * lx * 1.2, n.u.x * ly, n.u.y * ly, n.base.x - n.u.x * back, n.base.y - n.u.y * back);
      yctx.globalAlpha = n.alpha;
      yctx.filter = filter;
      yctx.drawImage(tex, -g.TW / 2, 0, tex.width / tex.res, tex.height / tex.res);
      yctx.restore();
    }
    yctx.save();
    if (n.poly && n.poly.length > 2) {
      // Over the nail bed the polish follows the real nail exactly (tucked under
      // the cuticle and side folds); past it, the chosen shape / extension takes over.
      yctx.clip(fitClip(n, n.nailLen * JOIN));
    } else if (n.palmSide) {
      // Palm to the camera: the finger hides the nail, only the tip that sticks
      // out past the fingertip shows (none for very short natural nails).
      yctx.clip(beyondClip(n, n.nailLen * PALM_TIP));
    }
    yctx.setTransform(v.x * lx, v.y * lx, n.u.x * ly, n.u.y * ly, n.base.x, n.base.y);
    yctx.globalAlpha = n.alpha;
    yctx.filter = filter;
    yctx.drawImage(tex, -g.TW / 2, 0, tex.width / tex.res, tex.height / tex.res);
    yctx.restore();

    // Without a measured outline, borrow the real nail's own light and gloss from
    // the frame so the polish shows the same highlights and curvature.
    if (!n.shade && !n.palmSide) {
      const sc = liveShade(sampler, n, g, unmap, `${hand.key}:${n.finger}`, live, freshFrame);
      if (sc) {
        yctx.save();
        yctx.setTransform(v.x * lx, v.y * lx, n.u.x * ly, n.u.y * ly, n.base.x, n.base.y);
        yctx.globalCompositeOperation = 'soft-light';
        yctx.globalAlpha = n.alpha * (live ? 0.35 : 0.8);   // live: keep the polish colour strong
        yctx.filter = 'none';
        yctx.drawImage(sc, -g.W / 2, 0, g.W, g.natY);
        yctx.restore();
      }
    }
  }

  const shaded = items.filter((it) => it.n.shade);
  if (shaded.length) {
    if (shadeCv.width !== cw || shadeCv.height !== ch) { shadeCv.width = cw; shadeCv.height = ch; }
    hctx.setTransform(1, 0, 0, 1, 0, 0);
    hctx.clearRect(bx, by, bw, bh);
    for (const { n } of shaded) {
      const sh = n.shade, p0 = map({ x: sh.x, y: sh.y }), p1 = map({ x: sh.x + sh.w, y: sh.y + sh.h });
      hctx.globalAlpha = n.alpha;
      hctx.drawImage(sh.canvas, p0.x, p0.y, p1.x - p0.x, p1.y - p0.y);
    }
    hctx.globalAlpha = 1;
    yctx.setTransform(1, 0, 0, 1, 0, 0);
    yctx.filter = 'none';
    yctx.globalCompositeOperation = 'soft-light';
    yctx.drawImage(shadeCv, bx, by, bw, bh, bx, by, bw, bh);
    yctx.globalCompositeOperation = 'source-over';
  }

  // Sensor grain, only where there is polish. Camera photos are never perfectly smooth.
  yctx.setTransform(1, 0, 0, 1, 0, 0);
  yctx.filter = 'none';
  yctx.globalAlpha = live ? 0.2 : 0.5;
  yctx.globalCompositeOperation = 'source-atop';
  const gs = Math.max(1, srcScale);
  const ox = live ? Math.random() * 128 : 0, oy = live ? Math.random() * 128 : 0;
  yctx.setTransform(gs, 0, 0, gs, ox, oy);
  yctx.fillStyle = grain();
  yctx.fillRect((bx - ox) / gs, (by - oy) / gs, bw / gs, bh / gs);
  yctx.setTransform(1, 0, 0, 1, 0, 0);
  yctx.globalCompositeOperation = 'source-over';
  yctx.globalAlpha = 1;

  // Composite: optical softness matched to the photo's resolution + a soft contact shadow.
  const soft = live ? 0.3 : Math.max(0.35, Math.min(2.5, 0.5 * srcScale));   // live: crisp edges
  sctx.setTransform(1, 0, 0, 1, 0, 0);
  sctx.globalAlpha = live ? 1 : state.opacity;   // live: fully opaque, no skin showing through
  // Live: no blur pass (costly every frame, and it softens the colour edge).
  sctx.filter = live ? 'none' : `blur(${soft.toFixed(2)}px)`;
  sctx.shadowColor = 'rgba(25,10,5,0.22)';
  sctx.shadowBlur = Math.max(1.5, avgW * (ext > 0 ? 0.07 : 0.045));
  sctx.shadowOffsetX = 0;
  sctx.shadowOffsetY = Math.max(0.6, avgW * 0.012);
  sctx.drawImage(layer, bx, by, bw, bh, bx, by, bw, bh);
  sctx.globalAlpha = 1;
  sctx.filter = 'none';
  sctx.shadowColor = 'transparent';
  sctx.shadowBlur = 0;
  sctx.shadowOffsetY = 0;
}

// ---------------------------------------------------------------- tracker

function ensureTracker() {
  if (!trackerPromise) {
    trackerPromise = (async () => {
      const t = new HandTracker();
      await t.init((msg) => { $('loadingText').textContent = msg; });
      tracker = t;
      return t;
    })().catch((e) => { trackerPromise = null; throw e; });
  }
  return trackerPromise;
}

// ---------------------------------------------------------------- camera mode

let fpsFrames = 0, fpsT0 = performance.now(), noHandSince = null;

async function openStream() {
  stopStream();
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: state.facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
  });
  video.srcObject = stream;
  await video.play();
  const fm = stream.getVideoTracks()[0]?.getSettings?.().facingMode;
  mirror = fm !== 'environment';
  tracker?.reset();
  countCameras();
}

function stopStream() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  video.srcObject = null;
}

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) { toast('Camera is not available in this browser. Try uploading a photo instead.'); return; }
  showLoading('Starting camera…');
  try {
    await ensureTracker();
    await openStream();
    photo = null;
    enterMode('camera');
    runCameraLoop();
  } catch (e) {
    console.error(e);
    stopStream();
    toast(e?.name === 'NotAllowedError' ? 'Camera permission was denied.' : 'Could not start the camera: ' + (e?.message || e));
    enterMode('home');
  } finally {
    hideLoading();
  }
}

// Recent camera frames. Hand detection finishes some time after the frame it ran
// on; showing the camera that much later, with landmarks interpolated to each
// shown frame's own time, keeps the nails on the fingers instead of trailing them.
const RING = 10;
// Measures the real nails once (nail segmentation on one still frame) and then
// places every live nail from that fit, like photo mode (see live-calib.js).
const calib = new LiveCalibrator();
calib.onFitted = (n) => toast(n === 5 ? '✓ Nails fitted to your real nails' : `✓ ${n} of 5 nails fitted`);
const ring = Array.from({ length: RING }, () => ({ cv: document.createElement('canvas'), t: -1 }));
let ringHead = 0, shownT = 0, delayMs = 0;

function pushFrame(now) {
  const f = ring[ringHead];
  ringHead = (ringHead + 1) % RING;
  if (f.cv.width !== video.videoWidth || f.cv.height !== video.videoHeight) {
    f.cv.width = video.videoWidth; f.cv.height = video.videoHeight;
  }
  f.cv.getContext('2d', { alpha: false }).drawImage(video, 0, 0);
  f.t = now;
}

/** The newest buffered frame taken at or before `t` (the oldest one if none is). */
function frameAt(t) {
  let best = null, oldest = null;
  for (const f of ring) {
    if (f.t < 0) continue;
    if (!oldest || f.t < oldest.t) oldest = f;
    if (f.t <= t && (!best || f.t > best.t)) best = f;
  }
  return best || oldest;
}

function runCameraLoop() {
  const token = ++loopToken;
  const rvfc = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
  let lastVideoTime = -1;
  for (const f of ring) f.t = -1;
  shownT = 0; delayMs = 0;
  calib.reset();

  const step = () => {
    if (token !== loopToken) return;
    if (video.readyState >= 2 && video.videoWidth && (rvfc || video.currentTime !== lastVideoTime)) {
      lastVideoTime = video.currentTime;
      const now = performance.now();
      pushFrame(now);
      tracker.pump(video, now);                 // starts detection in the worker if it's idle
      // Ease toward the wanted delay so the picture never stutters or runs backwards.
      delayMs += (tracker.displayDelayMs() - delayMs) * 0.05;
      const frame = frameAt(Math.max(shownT, now - delayMs));
      shownT = frame.t;
      const hands = tracker.handsAt(frame.t);   // landmarks at the moment this frame was taken
      calib.update(frame.cv, hands, now);
      calib.attach(hands);
      renderFrame(frame.cv, frame.cv.width, frame.cv.height, 'cover', mirror, hands, true);

      // Hand guide while no hand is in view (after a moment, so it doesn't flash).
      if (hands.length) noHandSince = null; else noHandSince ??= now;
      $('hint').classList.toggle('hidden', !(noHandSince && now - noHandSince > 700));

      fpsFrames++;
      if (now - fpsT0 > 500) {
        // Tell the user what to do next, not how fast the tracker is.
        let text = '', kind = '';
        if (!hands.length) text = '';
        else if (calib.note) { text = 'Fitting to your nails…'; kind = 'busy'; }
        else if (hands.some((h) => h.cal)) { text = 'Fitted to your nails'; kind = 'ok'; }
        else { text = 'Hold still to fit your nails'; kind = 'hint'; }
        if (DEBUG) {
          const track = tracker.detectMs ? ` · tracking ${Math.round(1000 / tracker.detectMs)}/s (${/CPU/.test(tracker.delegate) ? 'CPU' : 'GPU'})` : '';
          text = `${Math.round(fpsFrames * 1000 / (now - fpsT0))} fps${track}${text ? ' · ' + text : ''}`;
          kind += ' debug';
        }
        setPill(text, kind);
        $('fps').title = `Tracker: ${tracker.delegate}`;
        fpsFrames = 0; fpsT0 = now;
      }
    }
    if (rvfc) video.requestVideoFrameCallback(step); else requestAnimationFrame(step);
  };
  if (rvfc) video.requestVideoFrameCallback(step); else requestAnimationFrame(step);
}

async function switchCamera() {
  state.facing = state.facing === 'user' ? 'environment' : 'user';
  try { await openStream(); } catch (e) { toast('Could not switch camera'); console.error(e); }
}

// ---------------------------------------------------------------- photo mode

/** Decode a photo into a canvas with EXIF rotation applied and a sane size. */
async function loadPhotoCanvas(src) {
  const isFile = typeof src !== 'string';
  if (isFile && /hei[cf]/i.test(`${src.type} ${src.name}`)) {
    throw new Error('HEIC photos can’t be opened in this browser. Please share or export the photo as JPG and upload that.');
  }
  const url = isFile ? URL.createObjectURL(src) : src;
  const img = new Image();
  img.src = url;
  try { await img.decode(); } catch { throw new Error('That file could not be read as an image. Please use a JPG or PNG.'); }
  finally { if (isFile) setTimeout(() => URL.revokeObjectURL(url), 0); }
  // naturalWidth/Height and drawImage both follow the EXIF orientation.
  const sc = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
  const cv = document.createElement('canvas');
  cv.width = Math.round(img.naturalWidth * sc);
  cv.height = Math.round(img.naturalHeight * sc);
  cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
  return cv;
}

function paddedCanvas(src, frac) {
  const px = Math.round(src.width * frac), py = Math.round(src.height * frac);
  const cv = document.createElement('canvas');
  cv.width = src.width + px * 2; cv.height = src.height + py * 2;
  const c = cv.getContext('2d');
  c.fillStyle = '#808080'; c.fillRect(0, 0, cv.width, cv.height);
  c.drawImage(src, px, py);
  return { cv, back: (p) => ({ x: (p.x * cv.width - px) / src.width, y: (p.y * cv.height - py) / src.height, z: p.z * cv.width / src.width }) };
}

function rotatedCanvas(src, deg) {
  const cv = document.createElement('canvas');
  const swap = deg % 180 !== 0;
  cv.width = swap ? src.height : src.width; cv.height = swap ? src.width : src.height;
  const c = cv.getContext('2d');
  c.translate(cv.width / 2, cv.height / 2); c.rotate(deg * Math.PI / 180); c.drawImage(src, -src.width / 2, -src.height / 2);
  const zs = cv.width / src.width;
  const back = deg === 90 ? (p) => ({ x: p.y, y: 1 - p.x, z: p.z * zs })
    : deg === 270 ? (p) => ({ x: 1 - p.y, y: p.x, z: p.z * zs })
      : (p) => ({ x: 1 - p.x, y: 1 - p.y, z: p.z });
  return { cv, back };
}

/** Hand detection that also tries a zoomed-out and rotated copy (close-ups, sideways photos). */
async function detectHandsRobust(cv) {
  let hands = await tracker.detectImage(cv);
  if (hands.length) return hands;
  const tries = [paddedCanvas(cv, 0.3), rotatedCanvas(cv, 90), rotatedCanvas(cv, 270), rotatedCanvas(cv, 180)];
  for (const t of tries) {
    hands = await tracker.detectImage(t.cv);
    if (hands.length) return hands.map((h) => ({ ...h, lms: h.lms.map(t.back) }));
  }
  return [];
}

/** The status pill in the top bar; kind: '' | 'hint' | 'busy' | 'ok' (sets the dot colour). */
function setPill(text, kind = '') {
  const el = $('fps');
  if (el.textContent !== text) el.textContent = text;
  el.className = `status ${kind}`.trim();
  el.classList.toggle('hidden', !text);
}

function setStatus(text, ms = 0, kind = /…$/.test(text) ? 'busy' : 'ok') {
  setPill(text, kind);
  clearTimeout(setStatus.t);
  if (ms) setStatus.t = setTimeout(() => $('fps').classList.add('hidden'), ms);
}

async function openPhoto(src) {
  showLoading('Finding your hand…');
  try {
    await ensureTracker();
    loopToken++;
    stopStream();
    const canvas = await loadPhotoCanvas(src);
    const hands = await detectHandsRobust(canvas);
    hands.forEach((h, i) => { h.key = `${h.label}${i}`; h.hidden = new Set(); h.forced = new Set(); });
    photo = { canvas, hands };
    enterMode('photo');
    renderPhoto();
    if (!hands.length) {
      toast('No hand found in this photo. Use a clear, well-lit photo where your whole hand and fingers are visible.');
      return;
    }
    hideLoading();
    refineWithNailOutlines(photo);
  } catch (e) {
    console.error(e);
    toast(e?.message || String(e));
  } finally {
    hideLoading();
  }
}

/** Ask the server for the real nail outlines and fit each extension to them. */
async function refineWithNailOutlines(p) {
  setStatus('Fitting nails to your photo…');
  let fitted = 0;
  try {
    const blob = await new Promise((r) => p.canvas.toBlob(r, 'image/jpeg', 0.9));
    const fd = new FormData();
    fd.append('file', blob, 'hand.jpg');
    const res = await fetch('/api/nails', { method: 'POST', body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (photo !== p) return;
    fitted = fitNailOutlines(p.hands, data.predictions.map((q) => q.points), p.canvas.width, p.canvas.height);
    buildNailShading(p);
  } catch (e) {
    console.warn('Nail outline fitting unavailable, using landmark estimate', e);
  }
  if (photo !== p) return;
  renderPhoto();
  setStatus(fitted ? `Fitted to ${fitted} nail${fitted > 1 ? 's' : ''} · tap a finger to add/remove` : 'Estimated fit · tap a finger to add/remove', 6000, fitted ? 'ok' : 'hint');
}

/** Separable box blur of a w x h float map, radius r, in place (two passes ≈ gaussian). */
function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(src.length);
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < h; y++) {
      let acc = 0, row = y * w;
      for (let x = -r; x <= r; x++) acc += src[row + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        tmp[row + x] = acc / (2 * r + 1);
        acc += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        src[y * w + x] = acc / (2 * r + 1);
        acc += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
      }
    }
  }
  return src;
}

/**
 * For each real nail, a grey shading map (50% = no change) holding the photo's
 * own surface detail: the curve of the nail, its gloss highlight, the soft
 * shadow under the cuticle. Laid over the polish with soft-light, it makes the
 * polish look like it is on that nail rather than on top of the photo.
 * The map fades out at the nail's edge so there is no seam.
 */
function buildNailShading(p) {
  const W = p.canvas.width, H = p.canvas.height;
  const cv = document.createElement('canvas');
  const c = cv.getContext('2d', { willReadFrequently: true });
  for (const hand of p.hands) for (const fit of hand.fits || []) {
    if (!fit?.poly) continue;
    const pts = fit.poly.map((q) => ({ x: q.x * W, y: q.y * H }));
    const nw = Math.hypot((fit.r.x - fit.l.x) * W, (fit.r.y - fit.l.y) * H);
    const pad = Math.ceil(nw * 0.15 + 4);
    const x0 = Math.max(0, Math.floor(Math.min(...pts.map((q) => q.x)) - pad));
    const y0 = Math.max(0, Math.floor(Math.min(...pts.map((q) => q.y)) - pad));
    const x1 = Math.min(W, Math.ceil(Math.max(...pts.map((q) => q.x)) + pad));
    const y1 = Math.min(H, Math.ceil(Math.max(...pts.map((q) => q.y)) + pad));
    const w = x1 - x0, h = y1 - y0;
    if (w < 6 || h < 6 || nw < 6) continue;
    cv.width = w; cv.height = h;
    c.drawImage(p.canvas, -x0, -y0);
    const img = c.getImageData(0, 0, w, h).data;
    // Mask: the nail, pulled in slightly and feathered, so skin at its rim never shows through.
    const cx = pts.reduce((s, q) => s + q.x, 0) / pts.length, cy = pts.reduce((s, q) => s + q.y, 0) / pts.length;
    c.clearRect(0, 0, w, h);
    c.filter = `blur(${Math.max(1, nw * 0.06).toFixed(1)}px)`;
    c.fillStyle = '#000';
    c.fill(polyPath(pts.map((q) => ({ x: cx + (q.x - cx) * 0.94 - x0, y: cy + (q.y - cy) * 0.94 - y0 }))));
    c.filter = 'none';
    const mask = c.getImageData(0, 0, w, h).data;

    const L = new Float32Array(w * h);
    for (let i = 0; i < L.length; i++) L[i] = (0.2126 * img[i * 4] + 0.7152 * img[i * 4 + 1] + 0.0722 * img[i * 4 + 2]) / 255;
    let mean = 0, k = 0;
    for (let i = 0; i < L.length; i++) if (mask[i * 4 + 3] > 200) { mean += L[i]; k++; }
    if (k < 10) continue;
    mean /= k;
    const B = boxBlur(Float32Array.from(L), w, h, Math.max(2, Math.round(nw * 0.18)));
    const out = c.createImageData(w, h), o = out.data;
    // Fade out before the real nail's free edge: that edge is hidden under the
    // new tip, and copying its line would leave a seam across the polish.
    const C = { x: fit.c.x * W - x0, y: fit.c.y * H - y0 }, F = { x: fit.f.x * W - x0, y: fit.f.y * H - y0 };
    const ax = F.x - C.x, ay = F.y - C.y, al2 = Math.max(1, ax * ax + ay * ay);
    for (let i = 0; i < L.length; i++) {
      const px = i % w, py = (i - px) / w;
      const t = ((px - C.x) * ax + (py - C.y) * ay) / al2;
      const f = t < 0.45 ? 1 : t > 0.72 ? 0 : 1 - (t - 0.45) / 0.27;
      const along = f * f * (3 - 2 * f);
      const b = Math.max(0.04, B[i]);
      // Fine detail (gloss, ridges) at full strength, broad light fall-off gently.
      let v = 0.5 + 0.85 * (L[i] - b) / b + 0.35 * (b - mean) / Math.max(0.04, mean);
      v = Math.max(0, Math.min(1, v)) * 255;
      o[i * 4] = o[i * 4 + 1] = o[i * 4 + 2] = v;
      o[i * 4 + 3] = mask[i * 4 + 3] * along;
    }
    const sc = document.createElement('canvas');
    sc.width = w; sc.height = h;
    sc.getContext('2d').putImageData(out, 0, 0);
    fit.shade = { canvas: sc, x: x0 / W, y: y0 / H, w: w / W, h: h / H };
  }
}

function renderPhoto() {
  if (state.mode !== 'photo' || !photo) return;
  renderFrame(photo.canvas, photo.canvas.width, photo.canvas.height, 'contain', false, photo.hands);
}

/** Photo mode: tapping near a fingertip toggles that finger's nail. */
stage.addEventListener('click', (e) => {
  if (state.mode !== 'photo' || !photo?.hands.length || !lastView) return;
  const r = stage.getBoundingClientRect();
  const x = (e.clientX - r.left) * DPR, y = (e.clientY - r.top) * DPR;
  let best = null;
  for (const hand of photo.hands) {
    const P = hand.lms.map(lastView.map);
    const reach = Math.hypot(P[5].x - P[17].x, P[5].y - P[17].y) * 0.35 + 12 * DPR;
    FINGERS.forEach((f, i) => {
      const nx = (P[f.tip].x + P[f.dip].x) / 2, ny = (P[f.tip].y + P[f.dip].y) / 2;
      const d = Math.min(Math.hypot(x - P[f.tip].x, y - P[f.tip].y), Math.hypot(x - nx, y - ny));
      if (d < reach && (!best || d < best.d)) best = { d, hand, i };
    });
  }
  if (!best) return;
  const { hand, i } = best;
  const shown = placeNails(hand, lastView.map, lastView.sw, lastView.sh).some((n) => n.finger === i && n.alpha > 0.5);
  if (shown) { hand.hidden.add(i); hand.forced.delete(i); }
  else { hand.hidden.delete(i); hand.forced.add(i); }
  renderPhoto();
});

// ---------------------------------------------------------------- modes & chrome

function enterMode(mode) {
  state.mode = mode;
  const live = mode !== 'home';
  $('home').classList.toggle('hidden', live);
  ['backBtn', 'compareBtn', 'snapBtn'].forEach((id) => $(id).classList.toggle('hidden', !live));
  $('fps').classList.toggle('hidden', mode !== 'camera');
  $('switchBtn').classList.toggle('hidden', mode !== 'camera' || !hasTwoCameras);
  if (mode !== 'camera') $('hint').classList.add('hidden');
  document.body.classList.toggle('home', !live);
  if (live && narrow()) document.body.classList.add('collapsed');
  keepAwake(mode === 'camera');
  if (!live) {
    sctx.setTransform(1, 0, 0, 1, 0, 0);
    sctx.fillStyle = '#000'; sctx.fillRect(0, 0, stage.width, stage.height);
  }
}

function goHome() {
  loopToken++;
  stopStream();
  photo = null;
  enterMode('home');
}

// ---- device helpers

// Phones dim and lock the screen during a hands-only try-on; keep it awake.
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { wakeLock = null; }
}

// Only offer "switch camera" when there is a second camera to switch to.
let hasTwoCameras = isMobile;
async function countCameras() {
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    hasTwoCameras = cams.length > 1;
    $('switchBtn').classList.toggle('hidden', state.mode !== 'camera' || !hasTwoCameras);
  } catch { /* keep the guess */ }
}

// Leaving the app (switching tabs, locking the phone) frees the camera and
// battery; coming back resumes the live try-on.
let pausedCamera = false;
document.addEventListener('visibilitychange', async () => {
  if (state.mode !== 'camera') return;
  if (document.visibilityState === 'hidden') {
    pausedCamera = true;
    loopToken++;
    stopStream();
  } else if (pausedCamera) {
    pausedCamera = false;
    try { await openStream(); runCameraLoop(); keepAwake(true); }
    catch (e) { console.error(e); toast('Could not resume the camera'); goHome(); }
  }
});

/** Save the current look: share sheet on phones (saves to Photos), download elsewhere. */
function snapshot() {
  stage.toBlob(async (blob) => {
    if (!blob) return;
    const name = `nail-tryon-${Date.now()}.png`;
    if (isMobile && navigator.canShare) {
      const file = new File([blob], name, { type: 'image/png' });
      if (navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: 'My nail look' }); return; }
        catch (e) { if (e?.name === 'AbortError') return; }
      }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }, 'image/png');
}

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
}
function showLoading(msg) { $('loadingText').textContent = msg; $('loading').classList.add('show'); }
function hideLoading() { $('loading').classList.remove('show'); }

// ---------------------------------------------------------------- thumbnails (time-sliced)

const thumbQueue = [];
let pumping = false;
function queueThumb(canvas) {
  thumbQueue.push(canvas);
  if (!pumping) { pumping = true; requestAnimationFrame(pumpThumbs); }
}
function pumpThumbs() {
  const t0 = performance.now();
  while (thumbQueue.length && performance.now() - t0 < 7) {
    const c = thumbQueue.shift();
    if (c.isConnected && c._draw) c._draw(c);
  }
  if (thumbQueue.length) requestAnimationFrame(pumpThumbs); else pumping = false;
}

/** Grid that renders items in batches as the user scrolls. */
function lazyGrid(el, getItems, makeCard) {
  let items = [], shown = 0;
  const sentinel = document.createElement('div');
  sentinel.className = 'sentinel';
  const near = () => {
    const r = sentinel.getBoundingClientRect(), g = el.getBoundingClientRect();
    return r.top < g.bottom + 400 && r.left < g.right + 400;
  };
  const more = () => {
    const end = Math.min(items.length, shown + 48);
    const frag = document.createDocumentFragment();
    for (let i = shown; i < end; i++) frag.appendChild(makeCard(items[i]));
    shown = end;
    el.insertBefore(frag, sentinel);
    if (shown < items.length) requestAnimationFrame(() => { if (near()) more(); });
  };
  new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting) && shown < items.length) more(); },
    { root: el, rootMargin: '400px' }).observe(sentinel);
  return {
    reset() {
      items = getItems(); shown = 0;
      el.replaceChildren(sentinel);
      el.scrollTop = 0; el.scrollLeft = 0;
      more();
      return items.length;
    },
    redraw() { el.querySelectorAll('canvas').forEach(queueThumb); },
  };
}

function card({ title, sub, selected, draw, onClick, dataset = {} }) {
  const b = document.createElement('button');
  b.className = 'card' + (selected ? ' selected' : '');
  b.title = sub ? `${title} · ${sub}` : title;
  Object.assign(b.dataset, dataset);
  const c = document.createElement('canvas');
  c.width = 88; c.height = 132;
  c._draw = draw;
  b.appendChild(c);
  const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = title; b.appendChild(nm);
  if (sub) { const sb = document.createElement('span'); sb.className = 'sb'; sb.textContent = sub; b.appendChild(sb); }
  b.addEventListener('click', onClick);
  queueThumb(c);
  return b;
}

// ---------------------------------------------------------------- catalog: designs

function filteredDesigns() {
  const words = state.query.toLowerCase().split(/\s+/).filter(Boolean);
  return DESIGNS.filter((d) => (state.cat === 'all' || d.cat === state.cat) && words.every((w) => d.tags.includes(w)));
}

const designGrid = lazyGrid($('designGrid'), filteredDesigns, (d) => {
  const [title, sub] = d.name.split(' · ');
  return card({
    title, sub, selected: d === state.design, dataset: { id: d.id },
    draw: (c) => drawNailPreview(c, d, state.shape.id, state.length.ext, state.extType),
    onClick: () => selectDesign(d),
  });
});

function refreshDesigns() {
  const n = designGrid.reset();
  $('designCount').textContent = `${n.toLocaleString()} design${n === 1 ? '' : 's'}` +
    (n ? ` · works with all ${SHAPES.length} shapes and ${LENGTHS.length} lengths` : ' · try another search');
}

function buildCategoryChips() {
  const counts = {};
  DESIGNS.forEach((d) => { counts[d.cat] = (counts[d.cat] || 0) + 1; });
  const wrap = $('catChips');
  for (const c of CATEGORIES) {
    const b = document.createElement('button');
    b.className = 'chip' + (c.id === state.cat ? ' active' : '');
    b.textContent = `${c.name} ${c.id === 'all' ? DESIGNS.length : counts[c.id] || 0}`;
    b.onclick = () => {
      state.cat = c.id;
      wrap.querySelectorAll('.chip').forEach((x) => x.classList.toggle('active', x === b));
      refreshDesigns();
    };
    wrap.appendChild(b);
  }
}

// ---------------------------------------------------------------- catalog: extensions

const extGrid = lazyGrid($('extGrid'),
  () => EXTENSION_PRESETS.filter((p) => state.extFilter === 'all' || p.type.id === state.extFilter),
  (p) => card({
    title: p.name, sub: p.sub,
    selected: p.shape === state.shape && p.length === state.length && p.type === state.extType,
    dataset: { preset: p.id },
    draw: (c) => drawNailPreview(c, state.design, p.shape.id, p.length.ext, p.type),
    onClick: () => { setLook({ shape: p.shape, length: p.length, extType: p.type }); },
  }));

function refreshExtensions() {
  const n = extGrid.reset();
  $('extCount').textContent = `${n} extension styles · shown with your current design`;
}

function buildExtChips() {
  const wrap = $('extChips');
  for (const t of [{ id: 'all', name: 'All' }, ...EXTENSION_TYPES]) {
    const b = document.createElement('button');
    b.className = 'chip' + (t.id === state.extFilter ? ' active' : '');
    b.textContent = t.name;
    b.onclick = () => {
      state.extFilter = t.id;
      wrap.querySelectorAll('.chip').forEach((x) => x.classList.toggle('active', x === b));
      refreshExtensions();
    };
    wrap.appendChild(b);
  }
}

// ---------------------------------------------------------------- catalog: shape & length

function buildShapePane() {
  const seg = $('lengthSeg');
  for (const l of LENGTHS) {
    const b = document.createElement('button');
    b.className = 'chip'; b.dataset.length = l.id; b.textContent = l.name;
    b.onclick = () => {
      let extType = state.extType;
      if (l.ext === 0 && !extType.lengths.includes('natural')) extType = EXTENSION_TYPES.find((t) => t.id === 'natural');
      if (l.ext > 0 && extType.id === 'natural') extType = EXTENSION_TYPES.find((t) => t.id === 'gelx');
      setLook({ length: l, extType });
    };
    seg.appendChild(b);
  }
  const grid = $('shapeGrid');
  for (const s of SHAPES) {
    grid.appendChild(card({
      title: s.name, selected: s === state.shape, dataset: { shape: s.id },
      draw: (c) => drawNailPreview(c, state.design, s.id, Math.max(state.length.ext, 0.3), state.extType),
      onClick: () => setLook({ shape: s }),
    }));
  }
  const op = $('opacity');
  op.value = state.opacity;
  const showOp = () => { $('opacityVal').textContent = Math.round(state.opacity * 100) + '%'; };
  showOp();
  op.addEventListener('input', () => { state.opacity = parseFloat(op.value); showOp(); save(); requestRender(); });
}

// ---------------------------------------------------------------- selection

function selectDesign(d) {
  state.design = d;
  save();
  document.querySelectorAll('#designGrid .card.selected').forEach((c) => c.classList.remove('selected'));
  document.querySelector(`#designGrid .card[data-id="${CSS.escape(d.id)}"]`)?.classList.add('selected');
  extGrid.redraw();
  document.querySelectorAll('#shapeGrid canvas').forEach(queueThumb);
  updateSelection();
}

function setLook({ shape = state.shape, length = state.length, extType = state.extType }) {
  Object.assign(state, { shape, length, extType });
  save();
  designGrid.redraw();
  document.querySelectorAll('#shapeGrid canvas').forEach(queueThumb);
  updateSelection();
}

function updateSelection() {
  const d = state.design;
  const sel = $('selCanvas');
  drawNailPreview(sel, d, state.shape.id, state.length.ext, state.extType);
  $('selName').textContent = d.name;
  $('selSub').textContent = `${state.length.name} ${state.shape.name} · ${state.extType.name}`;

  document.querySelectorAll('#lengthSeg .chip').forEach((b) => b.classList.toggle('active', b.dataset.length === state.length.id));
  document.querySelectorAll('#shapeGrid .card').forEach((b) => b.classList.toggle('selected', b.dataset.shape === state.shape.id));
  document.querySelectorAll('#extGrid .card').forEach((b) =>
    b.classList.toggle('selected', b.dataset.preset === `${state.extType.id}-${state.shape.id}-${state.length.id}`));
  requestRender();
}

function surprise() {
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const preset = pick(EXTENSION_PRESETS);
  state.design = pick(DESIGNS);
  setLook({ shape: preset.shape, length: preset.length, extType: preset.type });
  selectDesign(state.design);
}

// ---------------------------------------------------------------- wiring

document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
  document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('active', p.id === 'pane-' + t.dataset.pane));
  if (document.body.classList.contains('collapsed') && t.dataset.pane === 'shape') document.body.classList.remove('collapsed');
}));

let searchTimer = null;
$('search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.query = e.target.value.trim(); refreshDesigns(); }, 150);
});

$('startBtn').onclick = startCamera;
$('uploadBtn').onclick = () => $('fileInput').click();
$('sampleBtn').onclick = () => openPhoto('/patterns/hand.webp');
$('fileInput').addEventListener('change', (e) => {
  const f = e.target.files?.[0];
  if (f) openPhoto(f);
  e.target.value = '';
});
$('backBtn').onclick = goHome;
$('switchBtn').onclick = switchCamera;
$('snapBtn').onclick = snapshot;
$('randomBtn').onclick = surprise;
$('sheetToggle').onclick = () => document.body.classList.toggle('collapsed');

// Phones: swipe the sheet's header down to shrink the catalog, up to expand it.
{
  const head = document.querySelector('#panel .sel');
  let y0 = null;
  head.addEventListener('pointerdown', (e) => { if (narrow() && e.pointerType !== 'mouse') y0 = e.clientY; });
  head.addEventListener('pointerup', (e) => {
    if (y0 === null) return;
    const dy = e.clientY - y0; y0 = null;
    if (Math.abs(dy) < 30) return;
    document.body.classList.toggle('collapsed', dy > 0);
  });
  head.addEventListener('pointercancel', () => { y0 = null; });
}

// Desktop keyboard: Esc goes back to the start screen.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.mode !== 'home' && !e.target.closest?.('input')) goHome();
});

// The sheet's height changes the stage size: re-render right away on rotate / resize.
window.addEventListener('orientationchange', () => setTimeout(resizeStage, 250));

const cmp = $('compareBtn');
const setCompare = (v) => { state.compare = v; requestRender(); };
cmp.addEventListener('pointerdown', () => { cmp.classList.add('on'); setCompare(true); });
['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => cmp.addEventListener(ev, () => { cmp.classList.remove('on'); setCompare(false); }));
cmp.addEventListener('contextmenu', (e) => e.preventDefault());   // long-press on phones

// Start screen: a fan of nails in a few eye-catching designs.
{
  const hero = $('hero');
  const picks = ['frenchClassic', 'chrome', 'leopard', 'aurora', 'glitter'];
  const pool = picks.map((a) => DESIGNS.find((d) => d.art === a || d.id.includes(a))).filter(Boolean);
  while (pool.length < 5) pool.push(DESIGNS[Math.floor(Math.random() * DESIGNS.length)]);
  const shapes = ['almond', 'coffin', 'stiletto', 'square', 'oval'];
  pool.slice(0, 5).forEach((d, i) => {
    const c = document.createElement('canvas');
    c.width = 108; c.height = 164;
    c.style.rotate = `${(i - 2) * 11}deg`;
    c.style.animationDelay = `${i * 70}ms`;
    const shape = SHAPES.find((sh) => sh.id === shapes[i]) || state.shape;
    drawNailPreview(c, d, shape.id, LENGTHS[Math.min(LENGTHS.length - 1, 2)].ext, state.extType);
    hero.appendChild(c);
  });
}

// ---------------------------------------------------------------- boot

const combos = DESIGNS.length * SHAPES.length * LENGTHS.length;
$('homeStats').innerHTML =
  `<div><b>${DESIGNS.length.toLocaleString()}</b>nail art designs</div>` +
  `<div><b>${EXTENSION_PRESETS.length}</b>extension styles</div>` +
  `<div><b>${SHAPES.length} × ${LENGTHS.length}</b>shapes × lengths</div>` +
  `<div><b>${combos.toLocaleString()}</b>possible looks</div>`;

buildCategoryChips();
buildExtChips();
buildShapePane();
refreshDesigns();
refreshExtensions();
updateSelection();
resizeStage();
enterMode('home');

// ?photo=/patterns/<file> opens one of the bundled sample photos directly.
const photoParam = new URLSearchParams(location.search).get('photo');
if (photoParam && /^\/patterns\/[\w.-]+$/.test(photoParam)) openPhoto(photoParam);
else {
  // Warm up the tracker in the background so "Live try-on" starts instantly.
  setTimeout(() => ensureTracker().catch((e) => console.warn('Tracker preload failed', e)), 600);
}
