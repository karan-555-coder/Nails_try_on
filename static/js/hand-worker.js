// Hand tracking off the main thread, so the page can keep drawing camera
// frames at full rate while detection runs in parallel.
//
// Messages in:  {type:'init', vendor, cdn, modelCdn}
//               {type:'video', id, bitmap, t}    (ImageBitmap, transferred)
//               {type:'image', id, bitmap}
// Messages out: {type:'ready', delegate} | {type:'error', message}
//               {type:'result', id, t, hands:[{label, score, lms:[{x,y,z}]}]}

let landmarker = null;       // up to two hands (photos, and live while two hands are in view)
let single = null;           // one hand only: much faster live tracking when just one hand is shown
let mode = null;
let twoMode = false, lastProbe = -1e9, missFrames = 0;
const PROBE_MS = 900;        // how often to look for a second hand while tracking one

async function loadVision(vendor, cdn, modelCdn) {
  try {
    const mod = await import(vendor + 'mediapipe/vision_bundle.js');
    const head = await fetch(vendor + 'models/hand_landmarker.task', { method: 'HEAD' });
    if (!head.ok) throw new Error('local model missing');
    return { mod, wasm: vendor + 'mediapipe/wasm', model: vendor + 'models/hand_landmarker.task' };
  } catch (e) {
    const mod = await import(cdn + '/vision_bundle.mjs');
    return { mod, wasm: cdn + '/wasm', model: modelCdn };
  }
}

async function init({ vendor, cdn, modelCdn, prefer = 'GPU', numHands = 2 }) {
  const v = await loadVision(vendor, cdn, modelCdn);
  const { FilesetResolver, HandLandmarker } = v.mod;
  // `true` selects the ES-module WASM loader, required inside module workers.
  const fileset = await FilesetResolver.forVisionTasks(v.wasm, true);
  const opts = (delegate) => ({
    baseOptions: { modelAssetPath: v.model, delegate },
    runningMode: 'VIDEO',
    numHands,
    minHandDetectionConfidence: 0.55,
    minHandPresenceConfidence: 0.55,
    minTrackingConfidence: 0.5,
  });
  let delegate = prefer;
  try {
    landmarker = await HandLandmarker.createFromOptions(fileset, opts(prefer));
  } catch (e) {
    delegate = prefer === 'GPU' ? 'CPU' : 'GPU';
    landmarker = await HandLandmarker.createFromOptions(fileset, opts(delegate));
  }
  try {
    single = await HandLandmarker.createFromOptions(fileset, { ...opts(delegate), numHands: 1 });
  } catch (e) { single = null; }      // fall back to always tracking two
  mode = 'VIDEO';
  return delegate;
}

function pack(res) {
  const handed = res.handedness || res.handednesses || [];
  return (res.landmarks || []).map((lms, i) => ({
    label: handed[i]?.[0]?.categoryName || 'Hand',
    score: handed[i]?.[0]?.score ?? 1,
    lms: lms.map((p) => ({ x: p.x, y: p.y, z: p.z })),
  }));
}

// Both live video and photos track up to two hands, so nails show on both
// hands at once. (Detection runs in this worker, so the extra palm-detection
// cost lowers the tracking rate a little but never the drawing frame rate.)
async function setMode(m) {
  if (mode === m) return;
  const img = m === 'IMAGE';
  await landmarker.setOptions({
    runningMode: m,
    numHands: 2,
    // A photo is one-shot, so accept less certain detections than live video.
    minHandDetectionConfidence: img ? 0.35 : 0.55,
    minHandPresenceConfidence: img ? 0.35 : 0.55,
  });
  mode = m;
}

// Messages are handled strictly one at a time. The handler awaits (setOptions
// when switching video <-> photo), and without this queue a second message could
// start while the landmarker is half-way through switching mode.
let queue = Promise.resolve();
self.onmessage = (e) => { queue = queue.then(() => handle(e.data)); };

async function handle(msg) {
  try {
    if (msg.type === 'init') {
      const delegate = await init(msg);
      self.postMessage({ type: 'ready', delegate });
    } else if (msg.type === 'video') {
      await setMode('VIDEO');
      // One hand in view: the single-hand model (fast). Every PROBE_MS, or while two
      // hands are in view, the two-hand model, which also finds a newly raised hand.
      let hands;
      if (!single || twoMode) {
        hands = pack(landmarker.detectForVideo(msg.bitmap, msg.t));
        if (hands.length >= 2) missFrames = 0;
        else if (single && ++missFrames > 20) { twoMode = false; lastProbe = msg.t; }
      } else {
        // The single-hand model's landmarks are always the ones shown while one
        // hand is in view: mixing in the other model's slightly different answer
        // every probe made the nails jump a little about once a second.
        hands = pack(single.detectForVideo(msg.bitmap, msg.t));
        if (msg.t - lastProbe > PROBE_MS) {
          lastProbe = msg.t;
          const both = pack(landmarker.detectForVideo(msg.bitmap, msg.t));
          if (both.length >= 2) { hands = both; twoMode = true; missFrames = 0; }
        }
      }
      msg.bitmap.close();
      self.postMessage({ type: 'result', id: msg.id, t: msg.t, hands });
    } else if (msg.type === 'image') {
      await setMode('IMAGE');
      const res = landmarker.detect(msg.bitmap);
      msg.bitmap.close();
      self.postMessage({ type: 'result', id: msg.id, hands: pack(res) });
    }
  } catch (err) {
    msg.bitmap?.close?.();
    self.postMessage({ type: 'error', id: msg.id, message: String(err?.message || err) });
  }
}
