// Procedural nail renderer.
//
// Every design is drawn into a small "nail texture" canvas in nail-local
// coordinates: x runs across the nail, y runs from the cuticle (y = 0) to the
// free edge / extension tip (y = H). The live renderer then maps that texture
// onto each tracked finger with a single affine drawImage, so per-frame cost is
// tiny no matter how complex the art is.

export const TEX_W = 96;   // texture pixels per nail width
export const NAT = 1.2;    // natural nail length (cuticle -> free edge) in nail widths
const MARGIN = 0.25;       // side margin (in widths) so flared shapes fit
const CUT = 0.16;          // cuticle arch depth, in widths

// Tip profiles. endW = width left at the very tip (0 = pointed),
// zone = how much of the length tapers (frac of free length, or at least minZ widths),
// p = curve exponent (2 = circular, 1 = straight taper, <1 = concave peak).
export const SHAPE_PROFILES = {
  square:    { endW: 0.9,  frac: 0,    minZ: 0.07, p: 2 },
  squoval:   { endW: 0.55, frac: 0,    minZ: 0.22, p: 2.6 },
  round:     { endW: 0,    frac: 0,    minZ: 0.5,  p: 2 },
  oval:      { endW: 0,    frac: 0.45, minZ: 0.6,  p: 2 },
  almond:    { endW: 0.08, frac: 0.6,  minZ: 0.7,  p: 1.7 },
  stiletto:  { endW: 0,    frac: 0.78, minZ: 0.8,  p: 1.15 },
  coffin:    { endW: 0.56, frac: 0.6,  minZ: 0.5,  p: 1.05 },
  ballerina: { endW: 0.48, frac: 0.7,  minZ: 0.55, p: 1.3 },
  edge:      { endW: 0,    frac: 0.7,  minZ: 0.7,  p: 1.0, ridge: true },
  mountain:  { endW: 0,    frac: 0.4,  minZ: 0.45, p: 0.75 },
  lipstick:  { endW: 0.9,  frac: 0,    minZ: 0.07, p: 2, slant: 0.45 },
  flare:     { endW: 0.9,  frac: 0,    minZ: 0.08, p: 2, flare: 0.42 },
};

// ---------------------------------------------------------------- utilities

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function rgbToHex(r, g, b) {
  const c = v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return '#' + c(r) + c(g) + c(b);
}
/** Lighten (amt > 0) or darken (amt < 0) a hex color; amt in [-1, 1]. */
export function shade(hex, amt) {
  const [r, g, b] = hexToRgb(hex);
  const t = amt < 0 ? 0 : 255, p = Math.abs(amt);
  return rgbToHex(r + (t - r) * p, g + (t - g) * p, b + (t - b) * p);
}
export function rgba(hex, a) {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r},${g},${b},${a})`;
}
export function luminance(hex) {
  const [r, g, b] = hexToRgb(hex);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

// ---------------------------------------------------------------- geometry

const geoCache = new Map();

/** Outline + metrics for a shape at a given extension amount (0 = natural). */
export function nailGeometry(shapeId, ext) {
  const key = shapeId + '|' + ext;
  let g = geoCache.get(key);
  if (g) return g;

  const P = SHAPE_PROFILES[shapeId] || SHAPE_PROFILES.squoval;
  const W = TEX_W;
  const c = CUT * W;
  const natY = NAT * W;
  const H = Math.round(natY * (1 + ext));
  const TW = Math.round(W * (1 + 2 * MARGIN));
  const cx = TW / 2;
  const free = H - c;
  const zone = Math.min(free, Math.max(P.minZ * W, P.frac * free));
  const flareStart = c + 0.5 * (natY - c);

  const halfW = (y, yEnd) => {
    let base;
    if (P.flare) {
      const f = Math.max(0, Math.min(1, (y - flareStart) / Math.max(1, H - flareStart)));
      base = 1 + P.flare * Math.pow(f, 1.3);
    } else {
      base = 1 - 0.05 * Math.max(0, (y - c) / free) * Math.min(1, ext);
    }
    const zStart = yEnd - zone;
    if (y <= zStart) return base;
    const s = Math.min(1, (y - zStart) / zone);
    return base * (P.endW + (1 - P.endW) * Math.pow(Math.max(0, 1 - Math.pow(s, P.p)), 1 / P.p));
  };

  const yL = H;
  const yR = P.slant ? H - P.slant * W * Math.min(1, 0.45 + ext) : H;
  const N = 40;
  const pts = [];
  for (let i = 0; i <= N; i++) {
    const y = c + (yL - c) * (i / N);
    pts.push([cx - halfW(y, yL) * W / 2, y]);
  }
  for (let i = N; i >= 0; i--) {
    const y = c + (yR - c) * (i / N);
    pts.push([cx + halfW(y, yR) * W / 2, y]);
  }
  const path = new Path2D();
  path.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) path.lineTo(pts[i][0], pts[i][1]);
  // Rounded cuticle arch back to the start.
  path.quadraticCurveTo(cx, -c, pts[0][0], pts[0][1]);
  path.closePath();

  g = { W, H, TW, cx, c, natY, x0: cx - W / 2, x1: cx + W / 2, path, ridge: !!P.ridge, ext };
  geoCache.set(key, g);
  return g;
}

// ---------------------------------------------------------------- art helpers

function fillAll(ctx, g, color) { ctx.fillStyle = color; ctx.fillRect(0, 0, g.TW, g.H + 2); }

// French / nude bases are sheer in real life: the nail bed's own pink, its
// lunula and surface detail show through. Drawing them semi-transparent lets
// the real nail in the photo / video do that work.
const SHEER = 0.58;
let sheerA = SHEER;          // per render: 1 = opaque base (live camera, where colour must read clearly)
function fillSheer(ctx, g, color) { fillAll(ctx, g, rgba(color, sheerA)); }

function dot(ctx, x, y, r, color) { ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill(); }

function heart(ctx, x, y, s, color) {
  ctx.fillStyle = color; ctx.beginPath();
  ctx.moveTo(x, y + s * 0.35);
  ctx.bezierCurveTo(x - s * 0.9, y - s * 0.25, x - s * 0.45, y - s * 0.95, x, y - s * 0.45);
  ctx.bezierCurveTo(x + s * 0.45, y - s * 0.95, x + s * 0.9, y - s * 0.25, x, y + s * 0.35);
  ctx.fill();
}

function star(ctx, x, y, r, color, points = 5, inner = 0.45, rot = -Math.PI / 2) {
  ctx.fillStyle = color; ctx.beginPath();
  for (let i = 0; i < points * 2; i++) {
    const rr = i % 2 ? r * inner : r, a = rot + i * Math.PI / points;
    ctx.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
  }
  ctx.closePath(); ctx.fill();
}

function flower(ctx, x, y, r, petal, center, n = 5, rot = 0) {
  ctx.fillStyle = petal;
  for (let i = 0; i < n; i++) {
    const a = rot + i * Math.PI * 2 / n;
    ctx.beginPath();
    ctx.ellipse(x + Math.cos(a) * r * 0.55, y + Math.sin(a) * r * 0.55, r * 0.5, r * 0.3, a, 0, Math.PI * 2);
    ctx.fill();
  }
  dot(ctx, x, y, r * 0.24, center);
}

function leaf(ctx, x, y, len, ang, color) {
  ctx.save(); ctx.translate(x, y); ctx.rotate(ang); ctx.fillStyle = color;
  ctx.beginPath(); ctx.moveTo(0, 0);
  ctx.quadraticCurveTo(len * 0.5, -len * 0.32, len, 0);
  ctx.quadraticCurveTo(len * 0.5, len * 0.32, 0, 0);
  ctx.fill(); ctx.restore();
}

function gem(ctx, x, y, r, color) {
  const gr = ctx.createRadialGradient(x - r * 0.35, y - r * 0.35, r * 0.05, x, y, r);
  gr.addColorStop(0, '#ffffff');
  gr.addColorStop(0.35, shade(color, 0.45));
  gr.addColorStop(0.8, color);
  gr.addColorStop(1, shade(color, -0.45));
  ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.55)'; ctx.lineWidth = Math.max(0.6, r * 0.12);
  ctx.beginPath();
  for (let i = 0; i < 6; i++) { const a = i * Math.PI / 3; ctx.lineTo(x + Math.cos(a) * r * 0.55, y + Math.sin(a) * r * 0.55); }
  ctx.closePath(); ctx.stroke();
}

function pearl(ctx, x, y, r, tint = '#f6efe6') {
  const gr = ctx.createRadialGradient(x - r * 0.3, y - r * 0.35, r * 0.05, x, y, r);
  gr.addColorStop(0, '#ffffff'); gr.addColorStop(0.5, tint); gr.addColorStop(1, shade(tint, -0.3));
  ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
}

function sparkles(ctx, g, rnd, n, colors, rMin, rMax, yFrom = 0, yTo = g.H, densityToTip = false) {
  for (let i = 0; i < n; i++) {
    let t = rnd();
    if (densityToTip) t = Math.sqrt(t);
    const y = yFrom + (yTo - yFrom) * t;
    const x = g.x0 - 4 + rnd() * (g.W + 8);
    const r = rMin + rnd() * (rMax - rMin);
    ctx.globalAlpha = 0.55 + rnd() * 0.45;
    dot(ctx, x, y, r, colors[(rnd() * colors.length) | 0]);
  }
  ctx.globalAlpha = 1;
}

function hexFlakes(ctx, g, rnd, n, colors, rMin, rMax) {
  for (let i = 0; i < n; i++) {
    const x = g.x0 + rnd() * g.W, y = rnd() * g.H, r = rMin + rnd() * (rMax - rMin), a = rnd() * Math.PI;
    ctx.fillStyle = colors[(rnd() * colors.length) | 0]; ctx.globalAlpha = 0.85;
    ctx.beginPath();
    for (let k = 0; k < 6; k++) { const aa = a + k * Math.PI / 3; ctx.lineTo(x + Math.cos(aa) * r, y + Math.sin(aa) * r); }
    ctx.closePath(); ctx.fill();
  }
  ctx.globalAlpha = 1;
}

/** Smile-line path across the nail: sides reach toward the cuticle, centre toward the tip. */
function smilePath(ctx, g, sy, smile, startNew = false) {
  const W = g.W, edgeY = sy - smile * 0.7 * W;
  if (startNew) ctx.moveTo(-2, edgeY); else ctx.lineTo(-2, edgeY);
  ctx.lineTo(g.x0, edgeY);
  ctx.quadraticCurveTo(g.cx, sy + smile * 1.5 * W, g.x1, edgeY);
  ctx.lineTo(g.TW + 2, edgeY);
}

/** Fill the tip region beyond a french smile line. */
function frenchRegion(ctx, g, sy, color, smile = 0.26) {
  ctx.fillStyle = color; ctx.beginPath();
  ctx.moveTo(-2, g.H + 4);
  smilePath(ctx, g, sy, smile);
  ctx.lineTo(g.TW + 2, g.H + 4);
  ctx.closePath(); ctx.fill();
}

function smileStroke(ctx, g, sy, color, width, smile = 0.26) {
  ctx.strokeStyle = color; ctx.lineWidth = width; ctx.beginPath();
  smilePath(ctx, g, sy, smile, true); ctx.stroke();
}

function smileY(g, depth) {
  // depth = how far the tip colour reaches past the natural free edge line (in widths)
  return Math.min(g.H - 0.12 * g.W, g.natY - depth * g.W);
}

function linGrad(ctx, x0, y0, x1, y1, stops) {
  const gr = ctx.createLinearGradient(x0, y0, x1, y1);
  stops.forEach((s, i) => gr.addColorStop(Array.isArray(s) ? s[0] : i / (stops.length - 1), Array.isArray(s) ? s[1] : s));
  return gr;
}

function blob(ctx, x, y, r, rnd, color) {
  ctx.fillStyle = color; ctx.beginPath();
  const n = 7;
  const radii = Array.from({ length: n }, () => r * (0.65 + rnd() * 0.5));
  for (let i = 0; i <= n; i++) {
    const a0 = (i % n) * Math.PI * 2 / n, a1 = ((i + 1) % n) * Math.PI * 2 / n;
    const r0 = radii[i % n], r1 = radii[(i + 1) % n];
    const p0 = [x + Math.cos(a0) * r0, y + Math.sin(a0) * r0];
    const p1 = [x + Math.cos(a1) * r1, y + Math.sin(a1) * r1];
    const mid = [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2];
    if (i === 0) ctx.moveTo(mid[0], mid[1]);
    else ctx.quadraticCurveTo(p0[0], p0[1], mid[0], mid[1]);
  }
  ctx.closePath(); ctx.fill();
}

// ---------------------------------------------------------------- arts

const SKIN_SHEER = 'rgba(245, 205, 195, 0.28)';

export const ARTS = {
  solid(ctx, g, c) { fillAll(ctx, g, c[0]); },

  // ---- French family
  frenchClassic(ctx, g, c) { fillSheer(ctx, g, c[0]); frenchRegion(ctx, g, smileY(g, 0.26), c[1]); },
  frenchDeep(ctx, g, c) { fillSheer(ctx, g, c[0]); frenchRegion(ctx, g, smileY(g, 0.5), c[1], 0.34); },
  frenchMicro(ctx, g, c) { fillSheer(ctx, g, c[0]); frenchRegion(ctx, g, smileY(g, 0.08), c[1], 0.12); },
  frenchSkinny(ctx, g, c) {
    fillSheer(ctx, g, c[0]);
    smileStroke(ctx, g, smileY(g, 0.26), c[1], g.W * 0.06);
  },
  frenchDouble(ctx, g, c) {
    fillSheer(ctx, g, c[0]);
    const sy = smileY(g, 0.24);
    frenchRegion(ctx, g, sy, c[1]);
    smileStroke(ctx, g, sy - 0.2 * g.W, c[2] || c[1], g.W * 0.05);
  },
  frenchReverse(ctx, g, c) {
    fillSheer(ctx, g, c[0]);
    ctx.fillStyle = c[1]; ctx.beginPath();
    ctx.ellipse(g.cx, g.c * 0.6, g.W * 0.36, g.W * 0.3, 0, 0, Math.PI * 2); ctx.fill();
  },
  frenchV(ctx, g, c) {
    fillSheer(ctx, g, c[0]);
    const sy = smileY(g, 0.3);
    ctx.fillStyle = c[1]; ctx.beginPath();
    ctx.moveTo(-2, sy + 0.05 * g.W); ctx.lineTo(g.cx, sy - 0.25 * g.W); ctx.lineTo(g.TW + 2, sy + 0.05 * g.W);
    ctx.lineTo(g.TW + 2, g.H + 4); ctx.lineTo(-2, g.H + 4); ctx.closePath(); ctx.fill();
  },
  frenchSide(ctx, g, c) {
    fillSheer(ctx, g, c[0]);
    const sy = smileY(g, 0.28);
    ctx.fillStyle = c[1]; ctx.beginPath();
    ctx.moveTo(-2, sy - 0.35 * g.W); ctx.quadraticCurveTo(g.cx, sy + 0.05 * g.W, g.TW + 2, sy + 0.25 * g.W);
    ctx.lineTo(g.TW + 2, g.H + 4); ctx.lineTo(-2, g.H + 4); ctx.closePath(); ctx.fill();
  },
  frenchGlitter(ctx, g, c, rnd) {
    fillSheer(ctx, g, c[0]);
    const sy = smileY(g, 0.3);
    ctx.save(); ctx.beginPath();
    ctx.moveTo(-2, g.H + 4); smilePath(ctx, g, sy, 0.26); ctx.lineTo(g.TW + 2, g.H + 4); ctx.closePath();
    ctx.clip();
    fillAll(ctx, g, shade(c[1], -0.15));
    sparkles(ctx, g, rnd, 260, [c[1], shade(c[1], 0.5), '#ffffff', shade(c[1], -0.3)], 0.8, 2.2, sy - 0.3 * g.W, g.H + 2);
    ctx.restore();
  },
  babyBoomer(ctx, g, c) {
    ctx.fillStyle = linGrad(ctx, 0, g.c, 0, g.H, [[0, rgba(c[0], sheerA)], [0.35, rgba(c[0], Math.min(1, sheerA + 0.1))], [1, c[1]]]);
    ctx.fillRect(0, 0, g.TW, g.H + 2);
  },

  // ---- Gradients
  ombreV(ctx, g, c) { ctx.fillStyle = linGrad(ctx, 0, 0, 0, g.H, [c[0], c[1]]); ctx.fillRect(0, 0, g.TW, g.H + 2); },
  ombreH(ctx, g, c) { ctx.fillStyle = linGrad(ctx, g.x0, 0, g.x1, 0, [c[0], c[1]]); ctx.fillRect(0, 0, g.TW, g.H + 2); },
  sunset(ctx, g, c) { ctx.fillStyle = linGrad(ctx, 0, 0, 0, g.H, [c[0], c[1], c[2] || c[0]]); ctx.fillRect(0, 0, g.TW, g.H + 2); },
  aura(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const cy = g.H * 0.5, r = Math.max(g.W, g.H) * 0.55;
    const gr = ctx.createRadialGradient(g.cx, cy, 0, g.cx, cy, r);
    gr.addColorStop(0, c[1]); gr.addColorStop(0.35, rgba(c[1], 0.85)); gr.addColorStop(1, rgba(c[1], 0));
    ctx.save(); ctx.translate(g.cx, cy); ctx.scale(0.75, 1); ctx.translate(-g.cx, -cy);
    ctx.fillStyle = gr; ctx.fillRect(-g.TW, -g.H, g.TW * 3, g.H * 3); ctx.restore();
  },

  // ---- Marble & stone
  marble(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 4; i++) {
      ctx.strokeStyle = rgba(i % 2 ? (c[2] || c[1]) : c[1], 0.55 + rnd() * 0.35);
      ctx.lineWidth = 0.8 + rnd() * (i === 0 ? 4 : 1.6);
      ctx.beginPath();
      let x = g.x0 + rnd() * g.W, y = -5;
      ctx.moveTo(x, y);
      while (y < g.H + 5) {
        const nx = x + (rnd() - 0.5) * g.W * 0.7, ny = y + g.W * (0.25 + rnd() * 0.35);
        ctx.quadraticCurveTo(x + (rnd() - 0.5) * g.W * 0.6, (y + ny) / 2, nx, ny);
        x = nx; y = ny;
      }
      ctx.stroke();
    }
  },
  smoke(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 6; i++) {
      const x = g.x0 + rnd() * g.W, y = rnd() * g.H, r = g.W * (0.3 + rnd() * 0.4);
      const gr = ctx.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, rgba(c[1], 0.55)); gr.addColorStop(1, rgba(c[1], 0));
      ctx.fillStyle = gr; ctx.fillRect(x - r, y - r, r * 2, r * 2);
    }
    ctx.strokeStyle = rgba(c[2] || '#ffffff', 0.7); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(g.x0, g.H * 0.2);
    ctx.bezierCurveTo(g.cx, g.H * 0.4, g.x0 + g.W * 0.2, g.H * 0.7, g.x1, g.H * 0.9); ctx.stroke();
  },
  quartz(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 5; i++) {
      ctx.fillStyle = rgba(i % 2 ? c[1] : (c[2] || c[1]), 0.25 + rnd() * 0.3);
      ctx.beginPath();
      const y = rnd() * g.H, h = g.W * (0.2 + rnd() * 0.5);
      ctx.moveTo(-2, y); ctx.lineTo(g.TW + 2, y - g.W * 0.4 + rnd() * 0.2 * g.W);
      ctx.lineTo(g.TW + 2, y - g.W * 0.4 + h); ctx.lineTo(-2, y + h); ctx.closePath(); ctx.fill();
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.75)'; ctx.lineWidth = 0.9;
    for (let i = 0; i < 3; i++) {
      const y = rnd() * g.H;
      ctx.beginPath(); ctx.moveTo(-2, y); ctx.lineTo(g.TW + 2, y - g.W * 0.35); ctx.stroke();
    }
  },

  // ---- Dots
  polka(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const s = g.W * 0.26, r = g.W * 0.07;
    for (let row = 0, y = s * 0.4; y < g.H + s; row++, y += s * 0.85)
      for (let x = (row % 2 ? s / 2 : 0) + g.x0 - s; x < g.x1 + s; x += s) dot(ctx, x, y, r, c[1]);
  },
  microDots(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    sparkles(ctx, g, rnd, 70, [c[1], c[2] || c[1]], 1.2, 2.4);
  },
  gradientDots(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const s = g.W * 0.2;
    for (let row = 0, y = g.c; y < g.H + s; row++, y += s * 0.85)
      for (let x = (row % 2 ? s / 2 : 0) + g.x0 - s; x < g.x1 + s; x += s)
        dot(ctx, x, y, g.W * 0.085 * Math.pow(y / g.H, 1.4), c[1]);
  },

  // ---- Geometric
  stripesV(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    ctx.fillStyle = c[1];
    for (let x = g.x0 + g.W * 0.08; x < g.x1; x += g.W * 0.27) ctx.fillRect(x, 0, g.W * 0.1, g.H + 2);
  },
  stripesD(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    ctx.save(); ctx.translate(g.cx, g.H / 2); ctx.rotate(-Math.PI / 4);
    const L = g.H + g.W;
    for (let x = -L, i = 0; x < L; x += g.W * 0.22, i++) {
      ctx.fillStyle = i % 2 ? c[1] : (c[2] || c[1]); ctx.fillRect(x, -L, g.W * 0.09, L * 2);
    }
    ctx.restore();
  },
  pinstripe(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    ctx.strokeStyle = c[1]; ctx.lineWidth = 1.3;
    ctx.beginPath(); ctx.moveTo(g.cx - g.W * 0.12, 0); ctx.lineTo(g.cx - g.W * 0.12, g.H + 2); ctx.stroke();
    ctx.strokeStyle = c[2] || c[1];
    ctx.beginPath(); ctx.moveTo(g.cx + g.W * 0.05, 0); ctx.lineTo(g.cx + g.W * 0.05, g.H + 2); ctx.stroke();
  },
  chevron(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const step = g.W * 0.3;
    ctx.lineWidth = g.W * 0.09; ctx.lineJoin = 'miter';
    for (let y = g.c, i = 0; y < g.H + step; y += step, i++) {
      ctx.strokeStyle = i % 2 ? (c[2] || c[1]) : c[1];
      ctx.beginPath(); ctx.moveTo(-2, y); ctx.lineTo(g.cx, y + step * 0.6); ctx.lineTo(g.TW + 2, y); ctx.stroke();
    }
  },
  checker(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const s = g.W * 0.25; ctx.fillStyle = c[1];
    for (let j = 0, y = 0; y < g.H + s; j++, y += s)
      for (let i = 0, x = g.x0 - s; x < g.x1 + s; i++, x += s) if ((i + j) % 2) ctx.fillRect(x, y, s, s);
  },
  plaid(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    ctx.fillStyle = rgba(c[1], 0.45);
    for (let x = g.x0; x < g.x1; x += g.W * 0.4) ctx.fillRect(x, 0, g.W * 0.16, g.H + 2);
    for (let y = 0; y < g.H; y += g.W * 0.4) ctx.fillRect(0, y, g.TW, g.W * 0.16);
    ctx.strokeStyle = c[2] || '#ffffff'; ctx.lineWidth = 1;
    for (let x = g.x0 + g.W * 0.27; x < g.x1; x += g.W * 0.4) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, g.H + 2); ctx.stroke(); }
    for (let y = g.W * 0.27; y < g.H; y += g.W * 0.4) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(g.TW, y); ctx.stroke(); }
  },
  triangles(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 7; i++) {
      ctx.fillStyle = [c[1], c[2] || c[1], shade(c[0], -0.25)][i % 3];
      const x = g.x0 + rnd() * g.W, y = rnd() * g.H, s = g.W * (0.18 + rnd() * 0.25);
      ctx.beginPath(); ctx.moveTo(x, y - s); ctx.lineTo(x + s, y + s * 0.6); ctx.lineTo(x - s, y + s * 0.6); ctx.closePath(); ctx.fill();
    }
  },
  colorBlock(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    ctx.fillStyle = c[1]; ctx.beginPath();
    ctx.moveTo(-2, g.H * 0.35); ctx.lineTo(g.TW + 2, g.H * 0.65); ctx.lineTo(g.TW + 2, g.H + 4); ctx.lineTo(-2, g.H + 4); ctx.fill();
    ctx.fillStyle = c[2] || shade(c[1], 0.4); ctx.beginPath();
    ctx.moveTo(g.cx, g.H * 0.5); ctx.lineTo(g.TW + 2, g.H * 0.65); ctx.lineTo(g.TW + 2, g.H + 4); ctx.lineTo(g.cx + g.W * 0.15, g.H + 4); ctx.fill();
  },
  negativeSpace(ctx, g, c) {
    fillAll(ctx, g, SKIN_SHEER);
    ctx.fillStyle = c[1]; ctx.beginPath();
    ctx.arc(g.x0, g.H * 0.75, g.W * 0.62, -Math.PI / 2, Math.PI / 2); ctx.fill();
    ctx.strokeStyle = c[2] || c[1]; ctx.lineWidth = 1.6; ctx.beginPath();
    ctx.arc(g.x1, g.H * 0.3, g.W * 0.4, Math.PI / 2, Math.PI * 1.5); ctx.stroke();
  },
  grid(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    ctx.strokeStyle = c[1]; ctx.lineWidth = 1.2;
    for (let x = g.x0; x < g.x1; x += g.W * 0.2) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, g.H + 2); ctx.stroke(); }
    for (let y = 0; y < g.H; y += g.W * 0.2) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(g.TW, y); ctx.stroke(); }
  },

  // ---- Animal print
  leopard(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    const n = Math.round(6 + g.H / g.W * 5);
    for (let i = 0; i < n; i++) {
      const x = g.x0 + rnd() * g.W, y = rnd() * g.H, r = g.W * (0.09 + rnd() * 0.07);
      blob(ctx, x, y, r * 0.85, rnd, c[1]);
      ctx.strokeStyle = c[2]; ctx.lineWidth = r * 0.45; ctx.lineCap = 'round';
      const a0 = rnd() * Math.PI * 2;
      ctx.beginPath(); ctx.arc(x, y, r * 1.05, a0, a0 + 1.6 + rnd()); ctx.stroke();
      ctx.beginPath(); ctx.arc(x, y, r * 1.05, a0 + 2.6, a0 + 3.8 + rnd()); ctx.stroke();
    }
  },
  zebra(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    ctx.fillStyle = c[1];
    for (let y = g.W * 0.15; y < g.H + g.W * 0.2; y += g.W * (0.22 + rnd() * 0.12)) {
      const fromLeft = rnd() > 0.5, len = g.W * (0.55 + rnd() * 0.5), th = g.W * (0.05 + rnd() * 0.05);
      const xs = fromLeft ? g.x0 - 4 : g.x1 + 4, dir = fromLeft ? 1 : -1;
      ctx.beginPath(); ctx.moveTo(xs, y - th);
      ctx.quadraticCurveTo(xs + dir * len * 0.5, y - th - g.W * 0.08, xs + dir * len, y + g.W * 0.05);
      ctx.quadraticCurveTo(xs + dir * len * 0.5, y + th, xs, y + th); ctx.closePath(); ctx.fill();
    }
  },
  tiger(ctx, g, c, rnd) {
    ctx.fillStyle = linGrad(ctx, g.x0, 0, g.x1, 0, [c[0], shade(c[0], 0.15), c[0]]); ctx.fillRect(0, 0, g.TW, g.H + 2);
    ctx.fillStyle = c[1];
    for (let y = g.W * 0.2; y < g.H; y += g.W * (0.28 + rnd() * 0.12)) {
      const side = rnd() > 0.5 ? 1 : -1, xs = side > 0 ? g.x0 - 3 : g.x1 + 3, len = g.W * (0.4 + rnd() * 0.35);
      ctx.beginPath(); ctx.moveTo(xs, y - g.W * 0.07);
      ctx.lineTo(xs + side * len, y + g.W * 0.08); ctx.lineTo(xs, y + g.W * 0.07); ctx.closePath(); ctx.fill();
    }
  },
  snake(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const s = g.W * 0.16;
    ctx.strokeStyle = c[1]; ctx.lineWidth = 1.4;
    for (let row = 0, y = 0; y < g.H + s; row++, y += s * 0.55)
      for (let x = g.x0 - s + (row % 2 ? s / 2 : 0); x < g.x1 + s; x += s) {
        ctx.fillStyle = row % 3 === 0 ? rgba(c[2] || c[1], 0.35) : 'rgba(0,0,0,0)';
        ctx.beginPath(); ctx.arc(x, y, s / 2, 0, Math.PI); ctx.fill(); ctx.stroke();
      }
  },
  cow(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 2 + g.H / g.W * 1.5; i++) blob(ctx, g.x0 + rnd() * g.W, rnd() * g.H, g.W * (0.16 + rnd() * 0.16), rnd, c[1]);
  },
  tortoise(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 10 + g.H / g.W * 4; i++) {
      ctx.globalAlpha = 0.35 + rnd() * 0.4;
      blob(ctx, g.x0 + rnd() * g.W, rnd() * g.H, g.W * (0.08 + rnd() * 0.16), rnd, i % 3 ? c[1] : (c[2] || c[1]));
    }
    ctx.globalAlpha = 1;
  },
  dalmatian(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 6 + g.H / g.W * 4; i++) blob(ctx, g.x0 + rnd() * g.W, rnd() * g.H, g.W * (0.04 + rnd() * 0.05), rnd, c[1]);
  },

  // ---- Floral
  daisy(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    flower(ctx, g.cx + (rnd() - 0.5) * g.W * 0.3, g.H * 0.62, g.W * 0.42, c[1], c[2] || '#f4c430', 8, rnd());
    if (g.H > g.W * 1.6) flower(ctx, g.cx - g.W * 0.2, g.H * 0.25, g.W * 0.25, c[1], c[2] || '#f4c430', 7, rnd());
  },
  roses(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    const n = Math.max(1, Math.round(g.H / g.W));
    for (let i = 0; i < n; i++) {
      const x = g.cx + (rnd() - 0.5) * g.W * 0.4, y = (i + 0.6) * g.H / (n + 0.2), r = g.W * 0.3;
      dot(ctx, x, y, r, c[1]);
      ctx.strokeStyle = shade(c[1], -0.35); ctx.lineWidth = 1.3; ctx.beginPath();
      for (let a = 0; a < Math.PI * 5; a += 0.2) ctx.lineTo(x + Math.cos(a) * a / (Math.PI * 5) * r * 0.9, y + Math.sin(a) * a / (Math.PI * 5) * r * 0.9);
      ctx.stroke();
      leaf(ctx, x + r * 0.8, y + r * 0.4, g.W * 0.3, 0.5, c[2] || '#3f7d4c');
    }
  },
  cherryBlossom(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    ctx.strokeStyle = c[2] || '#4a3426'; ctx.lineWidth = 2; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(g.x0 - 4, g.H * 0.9); ctx.quadraticCurveTo(g.cx, g.H * 0.55, g.x1 + 4, g.H * 0.2); ctx.stroke();
    for (let i = 0; i < 4 + g.H / g.W; i++) {
      const t = rnd(), x = g.x0 + t * g.W, y = g.H * (0.9 - t * 0.7) + (rnd() - 0.5) * g.W * 0.3;
      flower(ctx, x, y, g.W * (0.14 + rnd() * 0.08), c[1], shade(c[1], -0.4), 5, rnd());
    }
  },
  leaves(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    ctx.strokeStyle = c[1]; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(g.cx, g.H + 2); ctx.quadraticCurveTo(g.cx + g.W * 0.15, g.H * 0.5, g.cx - g.W * 0.05, g.c); ctx.stroke();
    for (let y = g.H * 0.85; y > g.c; y -= g.W * 0.22) {
      leaf(ctx, g.cx, y, g.W * (0.28 + rnd() * 0.1), -2.4 + rnd() * 0.3, c[1]);
      leaf(ctx, g.cx, y - g.W * 0.1, g.W * (0.28 + rnd() * 0.1), -0.7 - rnd() * 0.3, c[2] || c[1]);
    }
  },
  tinyFlowers(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 5 + g.H / g.W * 4; i++)
      flower(ctx, g.x0 + rnd() * g.W, rnd() * g.H, g.W * 0.13, c[1], c[2] || '#f4c430', 5, rnd() * 3);
  },
  sunflower(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    const x = g.cx, y = g.H * 0.6, r = g.W * 0.45;
    flower(ctx, x, y, r, c[1], c[1], 12, rnd());
    dot(ctx, x, y, r * 0.38, c[2] || '#5a3a1a');
    for (let i = 0; i < 18; i++) dot(ctx, x + (rnd() - 0.5) * r * 0.55, y + (rnd() - 0.5) * r * 0.55, 0.9, '#2c1a0a');
  },

  // ---- Cute icons
  hearts(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    heart(ctx, g.cx, g.H * 0.62, g.W * 0.36, c[1]);
    if (g.H > g.W * 1.5) heart(ctx, g.cx + g.W * 0.15, g.H * 0.28, g.W * 0.2, c[2] || c[1]);
    sparkles(ctx, g, rnd, 6, [c[2] || '#ffffff'], 0.8, 1.4);
  },
  stars(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 3 + g.H / g.W * 2; i++) star(ctx, g.x0 + rnd() * g.W, rnd() * g.H, g.W * (0.07 + rnd() * 0.12), i % 3 ? c[1] : (c[2] || c[1]), 5, 0.42, rnd());
  },
  moons(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    const x = g.cx, y = g.H * 0.55, r = g.W * 0.3;
    dot(ctx, x, y, r, c[1]); dot(ctx, x + r * 0.45, y - r * 0.2, r * 0.9, c[0]);
    for (let i = 0; i < 4; i++) star(ctx, g.x0 + rnd() * g.W, rnd() * g.H, g.W * 0.06, c[2] || c[1], 4, 0.3, 0);
  },
  butterflies(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    const x = g.cx, y = g.H * 0.6, s = g.W * 0.24;
    ctx.save(); ctx.translate(x, y); ctx.rotate((rnd() - 0.5) * 0.6);
    ctx.fillStyle = c[1];
    for (const sx of [-1, 1]) {
      ctx.beginPath(); ctx.ellipse(sx * s * 0.6, -s * 0.35, s * 0.62, s * 0.48, sx * 0.5, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.ellipse(sx * s * 0.45, s * 0.45, s * 0.4, s * 0.32, -sx * 0.5, 0, Math.PI * 2); ctx.fill();
    }
    ctx.fillStyle = c[2] || '#222'; ctx.fillRect(-1.2, -s * 0.8, 2.4, s * 1.6);
    ctx.restore();
  },
  smiley(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const x = g.cx, y = g.H * 0.6, r = g.W * 0.3;
    dot(ctx, x, y, r, c[1]);
    dot(ctx, x - r * 0.35, y - r * 0.2, r * 0.1, '#222'); dot(ctx, x + r * 0.35, y - r * 0.2, r * 0.1, '#222');
    ctx.strokeStyle = '#222'; ctx.lineWidth = r * 0.1; ctx.beginPath(); ctx.arc(x, y, r * 0.55, 0.2 * Math.PI, 0.8 * Math.PI); ctx.stroke();
  },
  cherries(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const x = g.cx, y = g.H * 0.65, r = g.W * 0.14;
    ctx.strokeStyle = c[2] || '#3f7d4c'; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(x - r, y); ctx.quadraticCurveTo(x - r * 0.2, y - r * 3, x + r * 0.6, y - r * 3.2); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(x + r * 1.1, y + r * 0.3); ctx.quadraticCurveTo(x + r * 0.6, y - r * 2, x + r * 0.6, y - r * 3.2); ctx.stroke();
    gem(ctx, x - r, y, r, c[1]); gem(ctx, x + r * 1.1, y + r * 0.3, r, c[1]);
  },
  clouds(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 2 + g.H / g.W; i++) {
      const x = g.x0 + rnd() * g.W, y = rnd() * g.H, r = g.W * 0.12;
      [[0, 0, 1], [1.1, 0.2, 0.8], [-1.1, 0.2, 0.8], [0.5, -0.5, 0.8]].forEach(([dx, dy, s]) => dot(ctx, x + dx * r, y + dy * r, r * s, c[1]));
    }
  },
  lightning(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const x = g.cx, y = g.H * 0.55, s = g.W * 0.45;
    ctx.fillStyle = c[1]; ctx.beginPath();
    ctx.moveTo(x + s * 0.2, y - s); ctx.lineTo(x - s * 0.35, y + s * 0.1); ctx.lineTo(x, y + s * 0.1);
    ctx.lineTo(x - s * 0.2, y + s); ctx.lineTo(x + s * 0.35, y - s * 0.15); ctx.lineTo(x, y - s * 0.15); ctx.closePath(); ctx.fill();
  },

  // ---- Abstract
  swirl(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    ctx.lineCap = 'round';
    [[c[1], 0.11, 0], [c[2] || shade(c[1], 0.4), 0.07, 1.3]].forEach(([col, w, ph]) => {
      ctx.strokeStyle = col; ctx.lineWidth = g.W * w; ctx.beginPath();
      for (let y = -4; y < g.H + 4; y += 2) ctx.lineTo(g.cx + Math.sin(y / g.W * 4 + ph) * g.W * 0.3, y);
      ctx.stroke();
    });
  },
  waves(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    for (let y = g.c, i = 0; y < g.H + 10; y += g.W * 0.22, i++) {
      ctx.strokeStyle = i % 2 ? c[1] : (c[2] || c[1]); ctx.lineWidth = g.W * 0.07; ctx.beginPath();
      for (let x = -2; x < g.TW + 2; x += 2) ctx.lineTo(x, y + Math.sin(x / g.W * 9) * g.W * 0.06);
      ctx.stroke();
    }
  },
  blobs(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 3 + g.H / g.W; i++) blob(ctx, g.x0 + rnd() * g.W, rnd() * g.H, g.W * (0.18 + rnd() * 0.18), rnd, [c[1], c[2] || c[1]][i % 2]);
  },
  tieDye(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 7; i++) {
      const x = g.x0 + rnd() * g.W, y = rnd() * g.H, r = g.W * (0.3 + rnd() * 0.4), col = [c[1], c[2] || c[1], c[0]][i % 3];
      const gr = ctx.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, rgba(col, 0.9)); gr.addColorStop(1, rgba(col, 0));
      ctx.fillStyle = gr; ctx.fillRect(x - r, y - r, r * 2, r * 2);
    }
  },
  galaxy(ctx, g, c, rnd) {
    fillAll(ctx, g, '#0b0b24');
    for (let i = 0; i < 6; i++) {
      const x = g.x0 + rnd() * g.W, y = rnd() * g.H, r = g.W * (0.3 + rnd() * 0.3), col = [c[0], c[1], c[2] || c[1]][i % 3];
      const gr = ctx.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, rgba(col, 0.75)); gr.addColorStop(1, rgba(col, 0));
      ctx.fillStyle = gr; ctx.fillRect(x - r, y - r, r * 2, r * 2);
    }
    sparkles(ctx, g, rnd, 50, ['#ffffff', '#fff6d0'], 0.4, 1.1);
    for (let i = 0; i < 2; i++) star(ctx, g.x0 + rnd() * g.W, rnd() * g.H, g.W * 0.05, '#ffffff', 4, 0.25, 0);
  },
  lines(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    ctx.strokeStyle = c[1]; ctx.lineWidth = 1.4; ctx.lineCap = 'round';
    for (let i = 0; i < 3; i++) {
      ctx.beginPath(); ctx.moveTo(g.x0 + rnd() * g.W, -2);
      ctx.bezierCurveTo(g.x0 + rnd() * g.W, g.H * 0.3, g.x0 + rnd() * g.W, g.H * 0.7, g.x0 + rnd() * g.W, g.H + 2); ctx.stroke();
    }
    for (let i = 0; i < 4; i++) dot(ctx, g.x0 + rnd() * g.W, rnd() * g.H, 1.8, c[2] || '#d4af37');
  },
  brush(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 5; i++) {
      ctx.save(); ctx.translate(g.x0 + rnd() * g.W, rnd() * g.H); ctx.rotate((rnd() - 0.5) * 1.4);
      ctx.fillStyle = rgba([c[1], c[2] || c[1]][i % 2], 0.75);
      ctx.beginPath(); ctx.ellipse(0, 0, g.W * (0.3 + rnd() * 0.2), g.W * 0.06, 0, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
  },

  // ---- Gems & 3D
  gemCuticle(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const r = g.W * 0.07;
    for (let i = -2; i <= 2; i++) gem(ctx, g.cx + i * r * 2.1, g.c + r * 1.6 - Math.abs(i) * 1.4, r, c[1]);
  },
  centerGem(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const x = g.cx, y = g.H * 0.5, r = g.W * 0.2;
    gem(ctx, x, y, r, c[1]);
    [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([dx, dy]) => gem(ctx, x + dx * r * 1.25, y + dy * r * 1.25, r * 0.28, c[2] || '#ffffff'));
  },
  pearls(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const r = g.W * 0.08;
    for (let y = g.c + r * 2; y < g.H - r; y += r * 2.1) pearl(ctx, g.cx, y, r, c[1]);
  },
  studs(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const s = g.W * 0.08;
    for (let i = -1; i <= 1; i++) {
      const x = g.cx + i * s * 2.4, y = g.natY * 0.75;
      ctx.fillStyle = linGrad(ctx, x - s, y - s, x + s, y + s, ['#fff7cc', c[1], shade(c[1], -0.4)]);
      ctx.beginPath(); ctx.moveTo(x, y - s); ctx.lineTo(x + s, y); ctx.lineTo(x, y + s); ctx.lineTo(x - s, y); ctx.closePath(); ctx.fill();
    }
  },
  rhinestoneTip(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const sy = smileY(g, 0.2), r = g.W * 0.06;
    for (let i = -3; i <= 3; i++) {
      const x = g.cx + i * r * 2, y = sy + 0.31 * g.W * 0.5 * (1 - (i / 3.5) ** 2) - 0.09 * g.W;
      gem(ctx, x, y, r, c[1]);
    }
  },
  crystalFull(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 18 + g.H / g.W * 12; i++) gem(ctx, g.x0 + rnd() * g.W, rnd() * g.H, g.W * (0.04 + rnd() * 0.06), [c[1], c[2] || c[1], '#ffffff'][i % 3]);
  },

  // ---- Seasonal
  candyCane(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    ctx.save(); ctx.translate(g.cx, g.H / 2); ctx.rotate(-Math.PI / 5);
    for (let x = -g.H, i = 0; x < g.H; x += g.W * 0.24, i++) { ctx.fillStyle = i % 2 ? c[1] : (c[2] || c[1]); ctx.fillRect(x, -g.H, g.W * 0.1, g.H * 2); }
    ctx.restore();
  },
  snowflakes(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    ctx.strokeStyle = c[1]; ctx.lineWidth = 1.3; ctx.lineCap = 'round';
    for (let i = 0; i < 2 + g.H / g.W * 1.5; i++) {
      const x = g.x0 + rnd() * g.W, y = rnd() * g.H, r = g.W * (0.1 + rnd() * 0.1);
      for (let k = 0; k < 6; k++) {
        const a = k * Math.PI / 3;
        ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + Math.cos(a) * r, y + Math.sin(a) * r); ctx.stroke();
      }
    }
  },
  christmas(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    const x = g.cx, y = g.H * 0.6, s = g.W * 0.4;
    ctx.fillStyle = c[1]; ctx.beginPath(); ctx.moveTo(x, y - s); ctx.lineTo(x + s * 0.6, y + s * 0.5); ctx.lineTo(x - s * 0.6, y + s * 0.5); ctx.closePath(); ctx.fill();
    star(ctx, x, y - s, s * 0.18, c[2] || '#f4c430');
    for (let i = 0; i < 5; i++) dot(ctx, x + (rnd() - 0.5) * s * 0.7, y + (rnd() - 0.1) * s * 0.5, 1.6, [c[2] || '#f4c430', '#d62828', '#ffffff'][i % 3]);
  },
  valentine(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 3 + g.H / g.W * 2; i++) heart(ctx, g.x0 + rnd() * g.W, rnd() * g.H, g.W * (0.1 + rnd() * 0.08), i % 2 ? c[1] : (c[2] || c[1]));
  },
  spiderWeb(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const ox = g.x0, oy = g.H; ctx.strokeStyle = c[1]; ctx.lineWidth = 1.1;
    for (let k = 0; k <= 5; k++) { const a = -Math.PI / 2 + k * Math.PI / 10; ctx.beginPath(); ctx.moveTo(ox, oy); ctx.lineTo(ox + Math.cos(a) * g.H * 2, oy + Math.sin(a) * g.H * 2); ctx.stroke(); }
    for (let r = g.W * 0.3; r < g.H * 1.5; r += g.W * 0.3) { ctx.beginPath(); ctx.arc(ox, oy, r, -Math.PI / 2, 0); ctx.stroke(); }
  },
  autumnLeaves(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 3 + g.H / g.W * 2; i++) leaf(ctx, g.x0 + rnd() * g.W, rnd() * g.H, g.W * (0.25 + rnd() * 0.15), rnd() * 6, [c[1], c[2] || c[1], '#c45c26'][i % 3]);
  },
  easter(ctx, g, c, rnd) {
    ctx.fillStyle = linGrad(ctx, 0, 0, 0, g.H, [c[0], c[1], c[2] || c[0]]); ctx.fillRect(0, 0, g.TW, g.H + 2);
    sparkles(ctx, g, rnd, 25, ['#ffffff'], 1, 2);
  },

  // ---- Chrome, metallic & effects
  chrome(ctx, g, c) {
    const t = c[0];
    ctx.fillStyle = linGrad(ctx, g.x0, 0, g.x1, 0, [
      [0, shade(t, -0.55)], [0.18, shade(t, 0.55)], [0.32, shade(t, -0.15)], [0.55, shade(t, 0.75)],
      [0.72, shade(t, -0.25)], [0.9, shade(t, 0.35)], [1, shade(t, -0.5)]]);
    ctx.fillRect(0, 0, g.TW, g.H + 2);
    ctx.fillStyle = linGrad(ctx, 0, 0, 0, g.H, ['rgba(255,255,255,0.25)', 'rgba(255,255,255,0)', 'rgba(0,0,0,0.2)']);
    ctx.fillRect(0, 0, g.TW, g.H + 2);
  },
  holo(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    ctx.globalAlpha = 0.55;
    ctx.fillStyle = linGrad(ctx, g.x0, 0, g.x1, g.H, ['#ff7eb6', '#ffd36e', '#8cf2c5', '#7ab8ff', '#c48bff', '#ff7eb6']);
    ctx.fillRect(0, 0, g.TW, g.H + 2); ctx.globalAlpha = 1;
    sparkles(ctx, g, rnd, 90, ['#ffffff', '#e0f7ff', '#ffe3f6'], 0.5, 1.3);
  },
  glazed(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    const gr = ctx.createRadialGradient(g.cx - g.W * 0.15, g.H * 0.4, 0, g.cx, g.H * 0.5, g.H * 0.8);
    gr.addColorStop(0, 'rgba(255,255,255,0.75)'); gr.addColorStop(0.4, 'rgba(255,225,245,0.4)');
    gr.addColorStop(0.7, 'rgba(200,230,255,0.3)'); gr.addColorStop(1, 'rgba(255,255,255,0.05)');
    ctx.fillStyle = gr; ctx.fillRect(0, 0, g.TW, g.H + 2);
  },
  aurora(ctx, g, c) {
    fillAll(ctx, g, c[0]);
    ctx.globalAlpha = 0.6;
    ctx.fillStyle = linGrad(ctx, 0, 0, g.TW, g.H, [c[1], 'rgba(255,255,255,0.1)', c[2] || c[1], 'rgba(255,255,255,0.1)']);
    ctx.fillRect(0, 0, g.TW, g.H + 2); ctx.globalAlpha = 1;
  },
  foil(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    for (let i = 0; i < 6 + g.H / g.W * 4; i++) {
      const x = g.x0 + rnd() * g.W, y = rnd() * g.H, s = g.W * (0.05 + rnd() * 0.14);
      ctx.fillStyle = linGrad(ctx, x - s, y - s, x + s, y + s, [shade(c[1], 0.5), c[1], shade(c[1], -0.3)]);
      ctx.beginPath();
      for (let k = 0; k < 5; k++) { const a = rnd() * Math.PI * 2; ctx.lineTo(x + Math.cos(a) * s, y + Math.sin(a) * s); }
      ctx.closePath(); ctx.fill();
    }
  },
  glitter(ctx, g, c, rnd) {
    fillAll(ctx, g, shade(c[0], -0.2));
    sparkles(ctx, g, rnd, 380 * g.H / g.W / 1.2, [c[0], shade(c[0], 0.45), shade(c[0], -0.4), '#ffffff'], 0.6, 1.8);
  },
  glitterFade(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    sparkles(ctx, g, rnd, 300 * g.H / g.W / 1.2, [c[1], shade(c[1], 0.5), '#ffffff'], 0.6, 1.7, g.c, g.H + 2, true);
  },
  chunkyGlitter(ctx, g, c, rnd) {
    fillAll(ctx, g, c[0]);
    hexFlakes(ctx, g, rnd, 45 * g.H / g.W, [c[1], c[2] || c[1], '#ffffff', shade(c[1], 0.4)], 1.5, 4);
  },
  catEye(ctx, g, c, rnd) {
    fillAll(ctx, g, shade(c[0], -0.35));
    ctx.save(); ctx.translate(g.cx, g.H * 0.5); ctx.rotate(-0.35);
    const bw = g.W * 0.55;
    const gr = ctx.createLinearGradient(-bw, 0, bw, 0);
    gr.addColorStop(0, rgba(c[1], 0)); gr.addColorStop(0.45, rgba(c[1], 0.85)); gr.addColorStop(0.5, rgba(shade(c[1], 0.6), 0.95));
    gr.addColorStop(0.55, rgba(c[1], 0.85)); gr.addColorStop(1, rgba(c[1], 0));
    ctx.fillStyle = gr; ctx.fillRect(-bw, -g.H, bw * 2, g.H * 2); ctx.restore();
    sparkles(ctx, g, rnd, 120, [shade(c[1], 0.5)], 0.3, 0.8);
  },
  velvet(ctx, g, c, rnd) {
    fillAll(ctx, g, shade(c[0], -0.3));
    const gr = ctx.createRadialGradient(g.cx, g.H * 0.5, 0, g.cx, g.H * 0.5, g.H * 0.6);
    gr.addColorStop(0, rgba(shade(c[0], 0.35), 0.9)); gr.addColorStop(1, rgba(c[0], 0));
    ctx.fillStyle = gr; ctx.fillRect(0, 0, g.TW, g.H + 2);
    sparkles(ctx, g, rnd, 260 * g.H / g.W / 1.2, [shade(c[0], 0.55), shade(c[0], 0.3)], 0.3, 0.8);
  },
};

// ---------------------------------------------------------------- finish + shading

function applyFinish(ctx, g, finish, rnd, baseColor, bold = false) {
  const W = g.W;
  // Bold (live camera): webcams already over-brighten small surfaces, so the
  // white reflections are kept small and the polish colour carries the look.
  const gk = bold ? 0.5 : 1;
  // Cylindrical curvature (the nail's C-curve) lit from one side: the far side
  // wall turns away from the light and falls into shadow, the near one less so.
  const side = ctx.createLinearGradient(g.x0, 0, g.x1, 0);
  const edge = finish === 'matte' ? 0.22 : 0.38;
  side.addColorStop(0, `rgba(0,0,0,${edge * 0.7})`); side.addColorStop(0.2, `rgba(0,0,0,${edge * 0.12})`);
  side.addColorStop(0.42, 'rgba(0,0,0,0)'); side.addColorStop(0.62, 'rgba(0,0,0,0.03)');
  side.addColorStop(0.84, `rgba(0,0,0,${edge * 0.4})`); side.addColorStop(1, `rgba(0,0,0,${edge})`);
  ctx.fillStyle = side; ctx.fillRect(0, 0, g.TW, g.H + 2);
  // Along the length: the plate curves down at the cuticle and toward the free
  // edge, so both ends are a little darker than the middle.
  const along = ctx.createLinearGradient(0, 0, 0, g.H);
  along.addColorStop(0, `rgba(0,0,0,${bold ? 0.06 : 0.14})`); along.addColorStop(0.3, 'rgba(0,0,0,0)');
  along.addColorStop(0.75, 'rgba(0,0,0,0)'); along.addColorStop(1, 'rgba(0,0,0,0.12)');
  ctx.fillStyle = along; ctx.fillRect(0, 0, g.TW, g.H + 2);

  if (finish === 'matte') {
    if (!bold) { ctx.fillStyle = 'rgba(255,255,255,0.07)'; ctx.fillRect(0, 0, g.TW, g.H + 2); }
    return;
  }
  if (finish === 'shimmer') sparkles(ctx, g, rnd, 160 * g.H / W / 1.2 * gk, ['#ffffff', shade(baseColor || '#ffffff', 0.6)], 0.3, 0.9);
  if (finish === 'pearl') {
    const gr = ctx.createLinearGradient(g.x0, 0, g.x1, g.H);
    gr.addColorStop(0, `rgba(255,210,240,${0.28 * gk})`); gr.addColorStop(0.5, `rgba(255,255,255,${0.32 * gk})`); gr.addColorStop(1, `rgba(200,230,255,${0.28 * gk})`);
    ctx.fillStyle = gr; ctx.fillRect(0, 0, g.TW, g.H + 2);
  }

  // Specular streak (elliptical radial gradient), strength depends on finish.
  const strength = gk * ({ gloss: 0.92, jelly: 0.95, shimmer: 0.7, pearl: 0.75, chrome: 0.95, metallic: 0.9 }[finish] ?? 0.85);
  const L = g.H - g.c;
  // Broad soft sheen on the lit side of the curve.
  const broad = ctx.createLinearGradient(g.x0, 0, g.x1, 0);
  broad.addColorStop(0.08, 'rgba(255,255,255,0)'); broad.addColorStop(0.3, `rgba(255,255,255,${strength * 0.2})`);
  broad.addColorStop(0.5, 'rgba(255,255,255,0)');
  ctx.fillStyle = broad; ctx.fillRect(0, g.c, g.TW, L);
  // Main specular: the reflection of a window / light, a long bright streak
  // with a hot core, following the plate's length, fading toward both ends.
  const streak = (cx, w, y0, y1, a) => {
    ctx.save();
    const lg = ctx.createLinearGradient(0, y0, 0, y1);
    lg.addColorStop(0, 'rgba(0,0,0,0)'); lg.addColorStop(0.2, 'rgba(0,0,0,1)');
    lg.addColorStop(0.7, 'rgba(0,0,0,1)'); lg.addColorStop(1, 'rgba(0,0,0,0)');
    const cg = ctx.createLinearGradient(cx - w, 0, cx + w, 0);
    cg.addColorStop(0, 'rgba(255,255,255,0)'); cg.addColorStop(0.25, `rgba(255,255,255,${a * 0.25})`);
    cg.addColorStop(0.42, `rgba(255,255,255,${a * 0.85})`); cg.addColorStop(0.5, `rgba(255,255,255,${a})`);
    cg.addColorStop(0.58, `rgba(255,255,255,${a * 0.85})`); cg.addColorStop(0.75, `rgba(255,255,255,${a * 0.25})`);
    cg.addColorStop(1, 'rgba(255,255,255,0)');
    // Draw the streak on its own little canvas so it can be faded along the length.
    const tmp = document.createElement('canvas');
    tmp.width = Math.ceil(g.TW); tmp.height = Math.ceil(g.H + 2);
    const t = tmp.getContext('2d');
    t.fillStyle = cg; t.fillRect(cx - w, y0, w * 2, y1 - y0);
    t.globalCompositeOperation = 'destination-in';
    t.fillStyle = lg; t.fillRect(0, 0, tmp.width, tmp.height);
    ctx.drawImage(tmp, 0, 0);
    ctx.restore();
  };
  streak(g.cx - W * 0.2, W * 0.1, g.c + L * 0.06, g.c + L * 0.82, strength);
  // Crisp hot core of the reflection: this is what reads as "wet" gloss.
  if (finish !== 'shimmer') streak(g.cx - W * 0.2, W * 0.03, g.c + L * 0.12, g.c + L * 0.72, Math.min(1, strength + 0.1));
  // A fainter second reflection on the other side of the curve.
  streak(g.cx + W * 0.27, W * 0.05, g.c + L * 0.2, g.c + L * 0.7, strength * 0.45);

  // Broad soft sheen near the cuticle.
  const top = ctx.createLinearGradient(0, 0, 0, g.c + W * 0.5);
  top.addColorStop(0, `rgba(255,255,255,${strength * 0.18})`); top.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = top; ctx.fillRect(0, 0, g.TW, g.c + W * 0.5);
}

/**
 * Shading every real nail has regardless of polish: the skin fold over the
 * cuticle casts a soft shadow onto the plate, and the free edge catches light
 * where the plate (or tip) leaves the finger.
 */
function applyAnatomy(ctx, g, bold = false) {
  const W = g.W;
  // Bold (opaque live polish): a strong band here reads as the edge of a sticker.
  const k = bold ? 0.5 : 1;
  const cut = ctx.createLinearGradient(0, 0, 0, g.c + W * 0.28);
  cut.addColorStop(0, `rgba(45,20,15,${0.32 * k})`); cut.addColorStop(0.45, `rgba(45,20,15,${0.1 * k})`); cut.addColorStop(1, 'rgba(45,20,15,0)');
  ctx.fillStyle = cut; ctx.fillRect(0, 0, g.TW, g.c + W * 0.28);
  // Thin bright lip along the free edge (thickness of the plate / extension).
  const lip = ctx.createLinearGradient(0, g.H - W * 0.1, 0, g.H);
  lip.addColorStop(0, 'rgba(255,255,255,0)'); lip.addColorStop(1, 'rgba(255,255,255,0.16)');
  ctx.fillStyle = lip; ctx.fillRect(0, g.H - W * 0.1, g.TW, W * 0.1 + 2);
}

// Nail plates are curved across their width (the "C-curve"): seen from above,
// the middle looks wider and the sides are compressed. TH = half-angle of the arc.
const CURVE_TH = 0.85;
const CURVE_EDGE_SLOPE = CURVE_TH * Math.cos(CURVE_TH) / Math.sin(CURVE_TH);

/** Screen position t' (−1..1 = nail sides) -> flat texture position t. */
function uncurve(tp) {
  const a = Math.abs(tp), s = Math.sign(tp);
  if (a <= 1) return s * Math.asin(a * Math.sin(CURVE_TH)) / CURVE_TH;
  return s * (1 + (a - 1) / CURVE_EDGE_SLOPE);
}

/** Resample a flat texture onto the curved plate, one device column at a time (seam-free). */
function curveWarp(src, g, res) {
  const out = document.createElement('canvas');
  out.width = src.width; out.height = src.height;
  const o = out.getContext('2d');
  o.imageSmoothingQuality = 'high';
  const half = g.W / 2;
  for (let X = 0; X < out.width; X++) {
    const xc = (X + 0.5) / res;                       // column centre, texture units
    const t = uncurve((xc - g.cx) / half);
    const t2 = uncurve((xc + 1 / res - g.cx) / half);
    const sx = (g.cx + t * half) * res, sw = Math.max(0.25, (t2 - t) * half * res);
    o.drawImage(src, sx - sw / 2, 0, sw, src.height, X, 0, 1, out.height);
  }
  return out;
}

/**
 * Render one nail texture.
 * @param design   {art, colors, finish, id}
 * @param shapeId  key of SHAPE_PROFILES
 * @param ext      extension amount (0 natural … ~1.5 extra long)
 * @param finger   0..4, varies the random seed so prints differ per finger
 * @param extType  optional {rim} tweaks from extension presets
 * @param opts     {res: device pixels per texture unit (1..3),
 *                  tint: CSS colour multiplied in to match the scene's light colour,
 *                  curve: wrap onto a curved nail plate (default true)}
 *
 * The returned canvas is res× larger than the texture; `cv.geo` holds the
 * geometry in texture units and `cv.res` the scale.
 */
export function renderNailTexture(design, shapeId, ext, finger = 1, extType = null, opts = {}) {
  const g = nailGeometry(shapeId, ext);
  const res = opts.res || 1;
  sheerA = opts.sheer ?? SHEER;
  const cv = document.createElement('canvas');
  cv.width = Math.round(g.TW * res); cv.height = Math.round((g.H + 2) * res);
  const ctx = cv.getContext('2d');
  ctx.scale(res, res);
  const rnd = mulberry32(hashStr(design.id) + finger * 7919);

  ctx.save();
  ctx.clip(g.path);
  if (design.finish === 'jelly') ctx.globalAlpha = opts.bold ? 0.95 : 0.78;
  const art = ARTS[design.art] || ARTS.solid;
  art(ctx, g, design.colors, rnd);
  ctx.globalAlpha = 1;
  applyFinish(ctx, g, design.finish || 'gloss', rnd, design.colors[0], !!opts.bold);
  applyAnatomy(ctx, g, !!opts.bold);

  if (g.ridge) { // apex ridge for "edge" nails
    ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(g.cx, g.natY * 0.5); ctx.lineTo(g.cx, g.H); ctx.stroke();
  }
  // Extension rim: thin bright line along the free edge for acrylic / hard gel looks.
  const rim = extType?.rim ?? 0;
  if (rim > 0 && ext > 0) {
    ctx.strokeStyle = `rgba(255,255,255,${0.2 * rim})`; ctx.lineWidth = 1.6; ctx.stroke(g.path);
  }
  // Scene light colour (warm indoor light, cool daylight, ...).
  if (opts.tint) {
    ctx.globalCompositeOperation = 'multiply';
    ctx.fillStyle = opts.tint; ctx.fillRect(0, 0, g.TW, g.H + 2);
    ctx.globalCompositeOperation = 'source-over';
  }
  // Free-edge thickness: real polish / extensions have a visible rim where the
  // plate ends, slightly darker on the underside with a thin catch-light on top.
  ctx.save();
  ctx.clip(g.path);
  ctx.beginPath(); ctx.rect(0, g.natY * 0.85, g.TW, g.H + 2); ctx.clip();
  ctx.strokeStyle = 'rgba(30,15,15,0.22)'; ctx.lineWidth = 2.6; ctx.stroke(g.path);
  ctx.strokeStyle = 'rgba(255,255,255,0.28)'; ctx.lineWidth = 0.9;
  ctx.translate(0, -1.4); ctx.stroke(g.path);
  ctx.restore();
  ctx.restore();

  // A barely-there edge along the sides and tip so the plate reads as having
  // thickness. Not at the cuticle: there the nail disappears under skin, and a
  // line would make it look like a sticker.
  ctx.save();
  ctx.beginPath(); ctx.rect(0, g.c * 1.6, g.TW, g.H + 2); ctx.clip();
  ctx.strokeStyle = 'rgba(40,20,20,0.10)'; ctx.lineWidth = 0.8; ctx.stroke(g.path);
  ctx.restore();

  // Feather the cuticle so the polish tucks under the skin fold instead of
  // ending in a hard printed arc.
  ctx.globalCompositeOperation = 'destination-in';
  // Bold: only the very rim is feathered so the rounded cuticle arch stays visible.
  const fade = ctx.createLinearGradient(0, 0, 0, g.c * (opts.bold ? 0.7 : 1.25));
  fade.addColorStop(0, `rgba(0,0,0,${opts.bold ? 0.45 : 0.15})`); fade.addColorStop(0.55, 'rgba(0,0,0,0.75)'); fade.addColorStop(1, 'rgba(0,0,0,1)');
  ctx.fillStyle = fade; ctx.fillRect(0, 0, g.TW, g.H + 2);
  ctx.globalCompositeOperation = 'source-over';

  const outCv = opts.curve === false ? cv : curveWarp(cv, g, res);
  outCv.geo = g;
  outCv.res = res;
  return outCv;
}

/** Small LRU cache for live-rendering textures. */
export class TextureCache {
  constructor(max = 80) { this.max = max; this.map = new Map(); }
  get(design, shapeId, ext, finger, extType, opts = {}) {
    const key = `${design.id}|${shapeId}|${ext}|${finger}|${extType?.id || ''}|${opts.res || 1}|${opts.tint || ''}|${opts.sheer ?? ''}|${opts.bold ? 1 : 0}|${opts.filter || ''}`;
    let t = this.map.get(key);
    if (t) { this.map.delete(key); this.map.set(key, t); return t; }
    if (opts.filter) {
      // A CSS filter baked in once, instead of applying ctx.filter every frame
      // (a per-draw filter costs GPU time the hand tracker needs).
      const { filter, ...rest } = opts;
      const base = this.get(design, shapeId, ext, finger, extType, rest);
      t = document.createElement('canvas');
      t.width = base.width; t.height = base.height;
      const c = t.getContext('2d');
      c.filter = filter;
      c.drawImage(base, 0, 0);
      t.geo = base.geo; t.res = base.res;
    } else {
      t = renderNailTexture(design, shapeId, ext, finger, extType, opts);
    }
    this.map.set(key, t);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    return t;
  }
}

/** Draw a nail preview (used for catalog thumbnails), tip pointing up, centred in a canvas. */
export function drawNailPreview(canvas, design, shapeId, ext, extType = null) {
  const ctx = canvas.getContext('2d');
  const tex = renderNailTexture(design, shapeId, ext, 1, extType);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const pad = canvas.height * 0.08;
  const scale = Math.min((canvas.height - pad * 2) / tex.height, (canvas.width - pad) / tex.width);
  const w = tex.width * scale, h = tex.height * scale;
  ctx.save();
  ctx.translate(canvas.width / 2, canvas.height / 2 + h / 2);
  ctx.scale(1, -1);
  ctx.drawImage(tex, -w / 2, 0, w, h);
  ctx.restore();
}
