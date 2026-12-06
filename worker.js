// Runs the stem-separation model (Demucs on ONNX Runtime Web) in a background thread,
// so splitting upcoming songs never stalls the page or the playhead.
//
// Messages in:  { type: 'load', lean }                    start loading the model (lean: a phone, go easy on memory)
//               { type: 'separate', id, left, right }     split one stereo clip (44.1 kHz Float32Arrays)
// Messages out: { type: 'status', text }                  loading progress, for the status line
//               { type: 'backend', backend }              'webgpu' (fast) or 'wasm' (CPU, much slower)
//               { type: 'ready' } / { type: 'fatal', message }
//               { type: 'progress', id, p }               0..1 while separating
//               { type: 'done', id, mixLevel, stems: [{ left, right, peaks, level }], ms }  drums, bass, other, vocals
//               { type: 'error', id, message }

const ORT_DIST = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
const DEMUCS_URL = 'https://cdn.jsdelivr.net/npm/demucs-web@1.0.2/src/index.js';
const PARTS = ['drums', 'bass', 'other', 'vocals'];
const PEAK_BINS = 800;

let ort, demucs, modelUrl, proc = null, backend = null, lean = false;
let loading = null, queue = Promise.resolve();

// The model is ~180 MB. Download it straight into one buffer (no copies, which matters on phones)
// and store it in the Cache API so later visits load it from disk.
async function getModel() {
  let cache = null;
  try {
    cache = await caches.open('unmix-model');
    const hit = await cache.match(modelUrl);
    if (hit) return await hit.arrayBuffer();
  } catch {}
  const res = await fetch(modelUrl);
  if (!res.ok) throw new Error(`Model download failed (${res.status})`);
  const saving = cache ? cache.put(modelUrl, res.clone()).catch(() => {}) : null;
  const total = +res.headers.get('Content-Length') || 0;
  const reader = res.body.getReader();
  let buf = total ? new Uint8Array(total) : null, chunks = [], got = 0, lastPct = -1;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (buf && got + value.length <= buf.length) buf.set(value, got); else { buf = null; chunks.push(value); }
    got += value.length;
    const pct = total ? Math.min(99, Math.round(got / total * 100)) : -1;
    if (pct !== lastPct) {
      lastPct = pct;
      postMessage({ type: 'status', text: `Downloading separation model (one time, ${Math.round((total || 180_500_000) / 1e6)} MB)${pct >= 0 ? ` · ${pct}%` : '…'}` });
    }
  }
  await saving;
  if (buf) return got === buf.length ? buf.buffer : buf.slice(0, got).buffer;
  return new Blob(chunks).arrayBuffer();  // no Content-Length: fall back to collecting chunks
}

// `model` is the downloaded buffer when we already hold it; otherwise it is re-read from the cache.
async function makeProcessor(providers, model) {
  const p = new demucs.DemucsProcessor({
    ort, sessionOptions: { executionProviders: providers },
  });
  await p.loadModel(model?.byteLength ? model : await getModel());
  return p;
}

function setBackend(name) { backend = name; postMessage({ type: 'backend', backend }); }

async function load() {
  postMessage({ type: 'status', text: 'Loading audio engine…' });
  [ort, demucs] = await Promise.all([import(ORT_DIST + 'ort.webgpu.min.mjs'), import(DEMUCS_URL)]);
  ort.env.wasm.wasmPaths = ORT_DIST;
  modelUrl = demucs.CONSTANTS.DEFAULT_MODEL_URL;
  let model = await getModel();  // first visit: download (with progress) and cache
  postMessage({ type: 'status', text: 'Starting separation model…' });
  // Use the GPU when this browser offers it here; many phones don't, or can't fit the model, so fall
  // back to the CPU (works everywhere, just slower).
  const adapter = self.navigator?.gpu ? await navigator.gpu.requestAdapter().catch(() => null) : null;
  if (adapter) {
    try { proc = await makeProcessor(['webgpu'], model); setBackend('webgpu'); }
    catch (err) { console.warn('WebGPU separation unavailable, using CPU', err); }
  }
  if (!proc) { proc = await makeProcessor(['wasm'], model); setBackend('wasm'); }
  model = null;  // the session has its own copy now
}

const rms = a => { let s = 0; for (let i = 0; i < a.length; i += 4) s += a[i] * a[i]; return Math.sqrt(s / (a.length / 4)); };

// Loudest sample in each of PEAK_BINS equal time slices, across both channels (for the waveform).
function peaksOf(left, right) {
  const peaks = new Float32Array(PEAK_BINS);
  for (let b = 0; b < PEAK_BINS; b++) {
    let m = 0;
    for (let i = Math.floor(b * left.length / PEAK_BINS), e = Math.floor((b + 1) * left.length / PEAK_BINS); i < e; i += 4) {
      const v = Math.max(Math.abs(left[i]), Math.abs(right[i])); if (v > m) m = v;
    }
    peaks[b] = m;
  }
  return peaks;
}

// The model takes exactly SEG samples (7.8 s) per pass. demucs-web's own loop steps through a clip with a
// fixed 25% overlap, which is 6 passes for a 30 s preview (the last one covering audio the fifth already
// reached). Here the passes are spread evenly with only as much overlap as the clip needs: 4 passes for a
// 30 s preview, cross-faded over the ~0.4 s where neighbours overlap. Each pass costs the same, so that is
// a third less work per song.
const SEG = 343980, BINS = 2048, FRAMES = 336, MIN_OVERLAP = 4410;

/* The model's spectrogram output, turned back into audio (an inverse STFT: 4096-point frames, hop 1024).
   This does the same job as demucs-web's standaloneMask + standaloneIspec, about three times faster: each
   frame's spectrum is the transform of a real signal, so it is inverted with one half-size complex FFT
   (even samples in the real part, odd samples in the imaginary part), using tables built once, and read
   straight from the model's output with no intermediate copies. */
const NFFT = 4096, HOP = 1024, HALF = NFFT / 2, PLANE = BINS * FRAMES;
const LEAD = 2 * HOP, SKIP = NFFT / 2 + 3 * (HOP / 2);  // two blank frames in front; samples dropped from the start
const dsp = (() => {
  const bits = Math.log2(HALF), rev = new Uint16Array(HALF);
  for (let i = 0; i < HALF; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
  const cosF = new Float64Array(HALF / 2), sinF = new Float64Array(HALF / 2);  // e^(2πik/HALF): the FFT's own factors
  for (let k = 0; k < HALF / 2; k++) { cosF[k] = Math.cos(2 * Math.PI * k / HALF); sinF[k] = Math.sin(2 * Math.PI * k / HALF); }
  const cosH = new Float64Array(HALF), sinH = new Float64Array(HALF);          // e^(2πik/NFFT): shifts the odd samples
  for (let k = 0; k < HALF; k++) { cosH[k] = Math.cos(2 * Math.PI * k / NFFT); sinH[k] = Math.sin(2 * Math.PI * k / NFFT); }
  const hann = new Float64Array(NFFT), win = new Float64Array(NFFT);
  for (let i = 0; i < NFFT; i++) { hann[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / NFFT)); win[i] = hann[i] / Math.sqrt(NFFT); }
  // Overlapping windows are divided out afterwards; that divisor only depends on the position.
  const norm = new Float64Array(SEG);
  for (let j = 0; j < SEG; j++) {
    const pos = SKIP + j;
    let sum = 0;
    for (let f = Math.max(0, Math.ceil((pos - NFFT + 1) / HOP)); f * HOP <= pos && f < FRAMES + 4; f++) sum += hann[pos - f * HOP] ** 2;
    norm[j] = sum > 1e-8 ? 1 / sum : 1;
  }
  return { rev, cosF, sinF, cosH, sinH, win, norm, re: new Float64Array(HALF), im: new Float64Array(HALF),
           ola: new Float64Array((FRAMES + 3) * HOP + NFFT) };
})();

// One channel of one stem: `data` holds its spectrogram as two [bins x frames] planes starting at reAt and imAt.
function fromSpectrogram(data, reAt, imAt) {
  const { rev, cosF, sinF, cosH, sinH, win, norm, re, im, ola } = dsp, out = new Float32Array(SEG);
  ola.fill(0);
  for (let f = 0; f < FRAMES; f++) {
    // Fold bins k and HALF-k into the half-size spectrum whose inverse holds even samples (real) and odd samples (imaginary).
    const dc = data[reAt + f];
    re[0] = dc; im[0] = dc;
    for (let k = 1; k < HALF; k++) {
      const a = k * FRAMES + f, b = (HALF - k) * FRAMES + f;
      const ar = data[reAt + a], ai = data[imAt + a], br = data[reAt + b], bi = -data[imAt + b];
      const dr = ar - br, di = ai - bi, c = cosH[k], s = sinH[k], j = rev[k];
      re[j] = ar + br - (dr * s + di * c);
      im[j] = ai + bi + (dr * c - di * s);
    }
    for (let size = 2; size <= HALF; size <<= 1) {
      const half = size >> 1, step = HALF / size;
      for (let i = 0; i < HALF; i += size) {
        for (let j = 0, t = 0; j < half; j++, t += step) {
          const a = i + j, b = a + half, wr = cosF[t], wi = sinF[t];
          const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        }
      }
    }
    for (let n = 0, at = LEAD + f * HOP; n < HALF; n++, at += 2) { ola[at] += re[n] * win[2 * n]; ola[at + 1] += im[n] * win[2 * n + 1]; }
  }
  for (let j = 0; j < SEG; j++) out[j] = ola[SKIP + j] * norm[j];
  return out;
}

async function split(left, right, onProgress) {
  const total = left.length, session = proc.session, t0 = performance.now();
  const n = total <= SEG ? 1 : Math.ceil((total - SEG) / (SEG - MIN_OVERLAP)) + 1;
  const starts = Array.from({ length: n }, (_, k) => n === 1 ? 0 : Math.round(k * (total - SEG) / (n - 1)));
  const out = PARTS.map(() => ({ left: new Float32Array(total), right: new Float32Array(total) }));

  // Hand one pass to the model. This returns as soon as the work is queued, not when it is done.
  const run = k => {
    const start = starts[k], len = Math.min(SEG, total - start);
    const segL = new Float32Array(SEG), segR = new Float32Array(SEG);
    segL.set(left.subarray(start, start + len)); segR.set(right.subarray(start, start + len));
    const input = demucs.prepareModelInput(segL, segR);
    const feeds = { [session.inputNames[0]]: new ort.Tensor('float32', input.waveform, [1, 2, SEG]) };
    if (session.inputNames.length > 1) feeds[session.inputNames[1]] = new ort.Tensor('float32', input.magSpec, [1, 4, BINS, FRAMES]);
    const pending = session.run(feeds);
    pending.catch(() => {});  // reported where it is awaited
    return pending;
  };

  // Turn one pass's output into audio and mix it into the result.
  const mix = (k, result) => {
    const start = starts[k], len = Math.min(SEG, total - start);
    // Two outputs: the waveform branch [1, 4 stems, 2 channels, samples] and the spectrogram branch, which
    // is turned back into audio here and added to it.
    let time = null, freq = null;
    for (const name of session.outputNames) {
      const tensor = result[name];
      if (tensor.dims.length === 4 && tensor.dims[2] === 2) time = tensor;
      else if (tensor.dims.length === 5 && tensor.dims[2] === 4) freq = tensor;
    }
    if (!time) throw new Error('Unexpected output from the separation model');
    const spec = freq ? freq.data : null;
    const wave = time.data, S = time.dims[3];
    // Fade in across the overlap with the previous pass and out across the overlap with the next; the two
    // fades add up to 1, so no normalising is needed afterwards.
    const fadeIn = k > 0 ? starts[k - 1] + SEG - start : 0, fadeOut = k < n - 1 ? start + SEG - starts[k + 1] : 0;
    for (let p = 0; p < PARTS.length; p++) {
      const fL = spec ? fromSpectrogram(spec, p * 4 * PLANE, (p * 4 + 1) * PLANE) : null;
      const fR = spec ? fromSpectrogram(spec, (p * 4 + 2) * PLANE, (p * 4 + 3) * PLANE) : null;
      const oL = out[p].left, oR = out[p].right, base = p * 2 * S;
      for (let i = 0; i < len; i++) {
        const w = i < fadeIn ? i / fadeIn : i >= len - fadeOut ? (len - i) / fadeOut : 1;
        oL[start + i] += w * (wave[base + i] + (fL ? fL[i] : 0));
        oR[start + i] += w * (wave[base + S + i] + (fR ? fR[i] : 0));
      }
    }
  };

  // On the GPU the model runs off this thread, so the next pass is started before this one's output is
  // processed: the two overlap instead of taking turns. That keeps two passes' output in memory at once
  // (about 55 MB more), so phones (`lean`) take turns instead.
  let pending = run(0), mixing = 0;
  for (let k = 0; k < n; k++) {
    let result = await pending;
    if (k + 1 < n && !lean) pending = run(k + 1);
    const t1 = performance.now();
    mix(k, result);
    mixing += performance.now() - t1;
    result = null;
    if (k + 1 < n && lean) pending = run(k + 1);
    onProgress((k + 1) / n);
  }
  return { out, ms: { total: Math.round(performance.now() - t0), mixing: Math.round(mixing), passes: n } };
}

async function separate({ id, left, right }, retried = false) {
  try {
    await loading;
    const { out, ms } = await split(left, right, p => postMessage({ type: 'progress', id, p }));
    const stems = PARTS.map(key => {
      const { left: l, right: r } = out[PARTS.indexOf(key)];
      return { left: l, right: r, peaks: peaksOf(l, r), level: rms(l) };
    });
    postMessage({ type: 'done', id, mixLevel: rms(left), stems, ms },
      stems.flatMap(s => [s.left.buffer, s.right.buffer, s.peaks.buffer]));
  } catch (err) {
    // Phones reset the GPU when the browser goes to the background, which breaks the session.
    // Rebuild it once (on the CPU if the GPU won't come back) and try this clip again.
    if (!retried && proc) {
      console.warn('Separation failed, rebuilding the session', err);
      try { proc = await makeProcessor([backend || 'wasm']); }
      catch { proc = await makeProcessor(['wasm']); setBackend('wasm'); }
      return separate({ id, left, right }, true);
    }
    postMessage({ type: 'error', id, message: err?.message || String(err) });
  }
}

onmessage = ({ data }) => {
  if (data.type === 'load') {
    lean = !!data.lean;
    loading ??= load().then(
      () => postMessage({ type: 'ready' }),
      err => { postMessage({ type: 'fatal', message: err?.message || String(err) }); throw err; });
  } else if (data.type === 'separate') {
    queue = queue.then(() => separate(data)).catch(() => {});  // one clip at a time
  }
};
