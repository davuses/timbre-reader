// Direct ONNX Runtime Web Kokoro-82M engine (no transformers.js wrapper overhead).
//  - Static 115-char Kokoro IPA tokenizer (bit-identical to AutoTokenizer)
//  - Voice style vectors loaded from the extension bundle (offline, instant)
//  - Optional voice blending (weighted mix of two style vectors)
//  - Reuses browser Cache Storage ("transformers-cache") for model weights
//  - Trailing/leading silence trimming for gapless sentence playback
import { phonemize, phonemizeWithWords, loadLexicon, setLexiconLoader } from "./phonemize.js";
import { SAMPLE_RATE, trimSilenceWithOffset } from "./audio.js";
export { SAMPLE_RATE, trimSilence, trimSilenceWithOffset, encodeWav } from "./audio.js";

let _ortWasm = null;
let _ortWebgpu = null;
async function loadOrt(device) {
  if (device === "webgpu") {
    if (!_ortWebgpu) _ortWebgpu = await import("onnxruntime-web/webgpu");
    return _ortWebgpu;
  }
  if (!_ortWasm) _ortWasm = await import("onnxruntime-web/wasm");
  return _ortWasm;
}

export const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX-timestamped";
const STYLE_DIM = 256;
const MAX_TOKENS = 509;
const CACHE_NAME = "transformers-cache";

const DTYPE_FILES = {
  fp32: "model.onnx",
  fp16: "model_fp16.onnx",
  q8: "model_quantized.onnx",
  q8f16: "model_q8f16.onnx",
  q4: "model_q4.onnx",
  q4f16: "model_q4f16.onnx",
  uint8: "model_uint8.onnx",
  uint8f16: "model_uint8f16.onnx",
};

// Exact vocabulary from onnx-community/Kokoro-82M-v1.0-ONNX/tokenizer.json
const VOCAB = Object.freeze({
  $: 0, ";": 1, ":": 2, ",": 3, ".": 4, "!": 5, "?": 6, "—": 9, "…": 10, '"': 11,
  "(": 12, ")": 13, "“": 14, "”": 15, " ": 16, "\u0303": 17, "ʣ": 18, "ʥ": 19, "ʦ": 20, "ʨ": 21,
  "ᵝ": 22, "ꭧ": 23, A: 24, I: 25, O: 31, Q: 33, S: 35, T: 36, W: 39, Y: 41,
  "ᵊ": 42, a: 43, b: 44, c: 45, d: 46, e: 47, f: 48, h: 50, i: 51, j: 52,
  k: 53, l: 54, m: 55, n: 56, o: 57, p: 58, q: 59, r: 60, s: 61, t: 62,
  u: 63, v: 64, w: 65, x: 66, y: 67, z: 68, "ɑ": 69, "ɐ": 70, "ɒ": 71, "æ": 72,
  "β": 75, "ɔ": 76, "ɕ": 77, "ç": 78, "ɖ": 80, "ð": 81, "ʤ": 82, "ə": 83, "ɚ": 85, "ɛ": 86,
  "ɜ": 87, "ɟ": 90, "ɡ": 92, "ɥ": 99, "ɨ": 101, "ɪ": 102, "ʝ": 103, "ɯ": 110, "ɰ": 111, "ŋ": 112,
  "ɳ": 113, "ɲ": 114, "ɴ": 115, "ø": 116, "ɸ": 118, "θ": 119, "œ": 120, "ɹ": 123, "ɾ": 125, "ɻ": 126,
  "ʁ": 128, "ɽ": 129, "ʂ": 130, "ʃ": 131, "ʈ": 132, "ʧ": 133, "ʊ": 135, "ʋ": 136, "ʌ": 138, "ɣ": 139,
  "ɤ": 140, "χ": 142, "ʎ": 143, "ʒ": 147, "ʔ": 148, "ˈ": 156, "ˌ": 157, "ː": 158, "ʰ": 162, "ʲ": 164,
  "↓": 169, "→": 171, "↗": 172, "↘": 173, "ᵻ": 177,
});

function tokenizePhonemes(phonemes, wordSpans = []) {
  const ids = [0];
  // charToTok[i] = index in `ids` corresponding to phonemes[i] (or next emitted token)
  const charToTok = new Int32Array(phonemes.length + 1);
  for (let i = 0; i < phonemes.length && ids.length <= MAX_TOKENS; i++) {
    charToTok[i] = ids.length;
    const id = VOCAB[phonemes[i]];
    if (id !== undefined) ids.push(id);
  }
  const endTok = ids.length;
  for (let i = phonemes.length; i >= 0 && charToTok[i] === 0 && i > 0; i--) {
    charToTok[i] = endTok;
  }
  charToTok[phonemes.length] = endTok;
  ids.push(0);

  const tokenWords = [];
  for (const w of wordSpans) {
    const psStart = Math.max(0, Math.min(w.psStart, phonemes.length));
    const psEnd = Math.max(psStart, Math.min(w.psEnd, phonemes.length));
    const tokStart = charToTok[psStart] || 1;
    const tokEnd = charToTok[psEnd] || endTok;
    if (tokEnd > tokStart && tokStart < ids.length - 1) {
      tokenWords.push({ s: w.charStart, e: w.charEnd, tokStart, tokEnd });
    }
  }

  const arr = new BigInt64Array(ids.length);
  for (let i = 0; i < ids.length; i++) arr[i] = BigInt(ids[i]);
  return { tokenIds: arr, tokenWords };
}

async function fetchModelBytes(dtype, progress) {
  const filename = DTYPE_FILES[dtype] || DTYPE_FILES.q8;
  const relFile = `onnx/${filename}`;
  const url = `https://huggingface.co/${MODEL_ID}/resolve/main/${relFile}`;

  const cache = typeof caches !== "undefined" ? await caches.open(CACHE_NAME) : null;
  if (cache) {
    const hit = await cache.match(url);
    if (hit) {
      progress?.({ status: "initiate", file: relFile });
      const buf = await hit.arrayBuffer();
      progress?.({ status: "progress", file: relFile, loaded: buf.byteLength, total: buf.byteLength });
      progress?.({ status: "done", file: relFile });
      return new Uint8Array(buf);
    }
  }

  progress?.({ status: "initiate", file: relFile });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${relFile} (${res.status})`);
  const total = Number(res.headers.get("content-length")) || 0;

  let bytes;
  if (res.body && progress) {
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      progress({ status: "progress", file: relFile, loaded, total });
    }
    bytes = new Uint8Array(loaded);
    let off = 0;
    for (const c of chunks) {
      bytes.set(c, off);
      off += c.byteLength;
    }
  } else {
    bytes = new Uint8Array(await res.arrayBuffer());
  }

  if (cache) {
    try {
      await cache.put(
        url,
        new Response(bytes, {
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(bytes.byteLength),
          },
        }),
      );
    } catch {}
  }
  progress?.({ status: "done", file: relFile });
  return bytes;
}

export class KokoroEngine {
  /**
   * @param {object} opts
   * @param {(id:string)=>Promise<ArrayBuffer>} opts.loadVoice loads a `<voice>.bin` style file
   * @param {string} [opts.wasmPaths] directory holding the onnxruntime wasm/mjs files
   */
  constructor({ loadVoice, loadLexicon: lexiconLoader, wasmPaths }) {
    this.loadVoice = loadVoice;
    this.wasmPaths = wasmPaths;
    if (lexiconLoader) setLexiconLoader(lexiconLoader);
    this.session = null;
    this.ort = null;
    this.device = null;
    this.dtype = null;
    this.voiceCache = new Map();
  }

  static async webgpuAvailable() {
    try {
      if (typeof navigator === "undefined" || !navigator.gpu) return false;
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      return !!adapter;
    } catch {
      return false;
    }
  }

  /**
   * @param {{device:"webgpu"|"wasm"|"cpu", dtype:string, progress?:(p:any)=>void, numThreads?:number, graphOptimizationLevel?:string}} opts
   */
  async load({ device, dtype, progress, numThreads, graphOptimizationLevel = "all" }) {
    const ort = await loadOrt(device);
    this.ort = ort;
    if (this.wasmPaths) ort.env.wasm.wasmPaths = this.wasmPaths;
    const hw = (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 1;
    const isolated = typeof self !== "undefined" && self.crossOriginIsolated;
    const defaultThreads = hw >= 8 ? Math.min(8, hw - 4) : Math.max(1, hw - 1);
    ort.env.wasm.numThreads = isolated ? (numThreads || defaultThreads) : 1;
    ort.env.wasm.proxy = false;
    if (ort.env.webgpu) ort.env.webgpu.powerPreference = "high-performance";

    // Preload default US Misaki lexicon in parallel with model load so first sentence adds 0ms.
    loadLexicon("a").catch(() => {});

    const bytes = await fetchModelBytes(dtype, progress);
    const executionProviders =
      device === "webgpu"
        ? [{ name: "webgpu", preferredLayout: "NHWC", validationMode: "wgpuOnly", storageBufferCacheMode: "bucket" }]
        : ["wasm"];

    this.session = await ort.InferenceSession.create(bytes, {
      executionProviders,
      graphOptimizationLevel,
      enableCpuMemArena: true,
      enableMemPattern: true,
    });
    this.device = device;
    this.dtype = dtype;
  }

  get ready() {
    return !!this.session;
  }

  async dispose() {
    try {
      await this.session?.release?.();
    } catch {}
    this.session = null;
  }

  async getVoice(id) {
    if (this.voiceCache.has(id)) return this.voiceCache.get(id);
    const buf = await this.loadVoice(id);
    const arr = new Float32Array(buf);
    this.voiceCache.set(id, arr);
    return arr;
  }

  /**
   * @param {string} text
   * @param {{voice?:string, speed?:number, blendVoice?:string|null, blendRatio?:number, skipCitations?:boolean, isFinal?:boolean, styleIndex?:number|null}} opts
   * @returns {Promise<{audio: Float32Array, sampleRate: number, phonemes: string, words: {s:number,e:number,t0:number,t1:number}[]}>}
   */
  async generate(
    text,
    { voice = "af_heart", speed = 1, blendVoice = null, blendRatio = 0.5, skipCitations = true, isFinal = true, styleIndex = null } = {},
  ) {
    if (!this.session) throw new Error("Model not loaded");
    const lang = voice.startsWith("b") ? "b" : "a";
    const { phonemes, wordSpans } = await phonemizeWithWords(text, lang, { skipCitations, isFinal });
    if (!phonemes) return { audio: new Float32Array(0), sampleRate: SAMPLE_RATE, phonemes, words: [] };

    const { tokenIds, tokenWords } = tokenizePhonemes(phonemes, wordSpans);
    const ownTokens = Math.min(Math.max(tokenIds.length - 2, 0), MAX_TOKENS);
    const numTokens =
      Number.isFinite(styleIndex) && styleIndex >= 0
        ? Math.min(Math.round(styleIndex), MAX_TOKENS)
        : ownTokens;
    const offset = numTokens * STYLE_DIM;

    let style = (await this.getVoice(voice)).slice(offset, offset + STYLE_DIM);
    if (blendVoice && blendVoice !== "none" && blendVoice !== voice && blendRatio > 0) {
      const other = (await this.getVoice(blendVoice)).slice(offset, offset + STYLE_DIM);
      const r = Math.min(1, Math.max(0, blendRatio));
      const mixed = new Float32Array(STYLE_DIM);
      for (let i = 0; i < STYLE_DIM; i++) mixed[i] = style[i] * (1 - r) + other[i] * r;
      style = mixed;
    }

    const ort = this.ort;
    const feeds = {
      input_ids: new ort.Tensor("int64", tokenIds, [1, tokenIds.length]),
      style: new ort.Tensor("float32", style, [1, STYLE_DIM]),
      speed: new ort.Tensor("float32", new Float32Array([speed]), [1]),
    };
    let out;
    try {
      out = await this.session.run(feeds);
    } finally {
      feeds.input_ids.dispose?.();
      feeds.style.dispose?.();
      feeds.speed.dispose?.();
    }
    const waveform = out.waveform || out[Object.keys(out)[0]];
    const predDur = out.pred_dur || out.durations || null;
    const raw = waveform.data instanceof Float32Array ? waveform.data : Float32Array.from(waveform.data);
    const { audio, trimStartSec } = trimSilenceWithOffset(raw);

    const words = [];
    if (predDur?.data?.length && tokenWords.length && raw.length > 0) {
      const durs = predDur.data;
      const n = durs.length;
      const cum = new Float64Array(n + 1);
      for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + Math.max(0, Number(durs[i]) || 0);
      const totalFrames = cum[n];
      if (totalFrames > 0) {
        const secPerFrame = raw.length / SAMPLE_RATE / totalFrames;
        const audioDurSec = audio.length / SAMPLE_RATE;
        for (const w of tokenWords) {
          const i0 = Math.min(w.tokStart, n);
          const i1 = Math.min(w.tokEnd, n);
          const t0 = Math.max(0, Math.min(audioDurSec, cum[i0] * secPerFrame - trimStartSec));
          const t1 = Math.max(t0, Math.min(audioDurSec, cum[i1] * secPerFrame - trimStartSec));
          words.push({ s: w.s, e: w.e, t0: Number(t0.toFixed(3)), t1: Number(t1.toFixed(3)) });
        }
      }
    }

    waveform.dispose?.();
    predDur?.dispose?.();
    return { audio, sampleRate: SAMPLE_RATE, phonemes, words };
  }
}
