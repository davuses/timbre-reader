// Timbre Offscreen Audio Coordinator: manages the synthesis worker, adaptive zero-stutter
// Web Audio scheduling queue, MediaSession controls, preview playback, and idle model unloading.
import { DEFAULT_SETTINGS, resolveModelConfig } from "../shared/settings.js";
import { splitClauses } from "../shared/chunker.js";
import { VOICES } from "../shared/voices.js";
import { SAMPLE_RATE, computePauseSec } from "../engine/audio.js";

const MSG_TARGET = "offscreen";
const CACHE_NAME = "transformers-cache";
const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });

let cfg = { ...DEFAULT_SETTINGS };
let hasWebGpu = null;
let workerThreads = 1;

const modelState = {
  status: "unloaded", // unloaded | loading | ready | error
  device: null,
  dtype: null,
  error: null,
  note: null,
  progress: { pct: 0, loaded: 0, total: 0, file: "" },
};

const downloadTracker = new Map();
const FALLBACK_MODEL_BYTES = [
  [/model_q4f16\.onnx/, 154e6],
  [/model_q4\.onnx/, 305e6],
  [/model_quantized\.onnx|model_q8/, 92.4e6],
  [/model_fp16\.onnx/, 163e6],
  [/model\.onnx/, 326e6],
];

// --- Worker RPC ---
let rpcSeq = 1;
const inflight = new Map();
const RPC_TIMEOUTS = { generate: 120_000, probe: 15_000, dispose: 15_000 };

function workerCall(payload, transfer = []) {
  const id = rpcSeq++;
  return new Promise((resolve, reject) => {
    const ms = RPC_TIMEOUTS[payload.type];
    const timer = ms
      ? setTimeout(() => {
          if (inflight.delete(id)) reject(new Error(`${payload.type} timed out after ${ms / 1000}s`));
        }, ms)
      : null;
    inflight.set(id, {
      resolve: (val) => {
        if (timer) clearTimeout(timer);
        resolve(val);
      },
      reject: (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      },
    });
    worker.postMessage({ ...payload, id }, transfer);
  });
}

function estimateBytes(fileName) {
  for (const [re, bytes] of FALLBACK_MODEL_BYTES) {
    if (re.test(fileName)) return bytes;
  }
  return 0;
}

function updateDownloadProgress(info) {
  if (!info?.file) return;
  if (info.status === "initiate" || info.status === "download" || info.status === "progress") {
    const rec = downloadTracker.get(info.file) || { loaded: 0, total: 0, estimated: false, done: false };
    rec.loaded = Math.max(rec.loaded, info.loaded || 0);
    if (info.total) {
      rec.total = info.total;
      rec.estimated = false;
    } else if (!rec.total) {
      rec.total = Math.max(estimateBytes(info.file), rec.loaded);
      rec.estimated = rec.total > 0;
    }
    if (rec.estimated) rec.total = Math.max(rec.total, rec.loaded);
    downloadTracker.set(info.file, rec);
  } else if (info.status === "done") {
    const rec = downloadTracker.get(info.file);
    if (rec) {
      rec.done = true;
      if (rec.estimated) rec.total = rec.loaded;
      else rec.loaded = rec.total || rec.loaded;
    }
  }

  let loaded = 0;
  let total = 0;
  let estimated = false;
  for (const rec of downloadTracker.values()) {
    loaded += rec.loaded;
    total += rec.total;
    estimated ||= rec.estimated && !rec.done;
  }
  const pct = total ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
  modelState.progress = { pct, loaded, total, estimated, file: info.file };
  scheduleBroadcast();
}

worker.onmessage = ({ data: msg }) => {
  if (msg.type === "progress") {
    updateDownloadProgress(msg.progress);
    return;
  }
  const waiter = inflight.get(msg.id);
  if (!waiter) return;
  inflight.delete(msg.id);
  if (msg.type === "error") {
    waiter.reject(new Error(msg.error));
  } else if (msg.type === "cancelled") {
    waiter.reject(Object.assign(new Error("cancelled"), { cancelled: true }));
  } else {
    waiter.resolve(msg);
  }
};

worker.onerror = (evt) => {
  console.error("[Timbre] worker crashed:", evt);
  modelState.status = "error";
  modelState.error = evt.message || "Synthesis worker crashed";
  for (const w of inflight.values()) w.reject(new Error(modelState.error));
  inflight.clear();
  broadcastState();
};

function shortError(err) {
  const txt = String(err?.message || err);
  return txt.length > 200 ? `${txt.slice(0, 200)}…` : txt;
}

// --- Idle memory cleanup ---
let lastActiveAt = Date.now();
const markActive = () => {
  lastActiveAt = Date.now();
};

async function unloadModel(reason) {
  try {
    await workerCall({ type: "dispose" });
  } catch {}
  audioCache.clear();
  modelState.status = "unloaded";
  modelState.device = null;
  modelState.dtype = null;
  modelState.note = null;
  console.info(`[Timbre] model unloaded (${reason})`);
  broadcastState();
}

setInterval(async () => {
  const timeoutMin = Number(cfg.idleUnload);
  if (!timeoutMin || timeoutMin <= 0 || loadingPromise) return;
  if (Date.now() - lastActiveAt < timeoutMin * 60_000) return;
  if (activeSession && activeSession.status !== "paused") return;
  if (activeSession) {
    if (modelState.status === "ready") await unloadModel("paused timeout");
    return;
  }
  if (modelState.status === "ready") await unloadModel("idle timeout");
  chrome.runtime.sendMessage({ target: "background", type: "engineIdle" }).catch(() => {});
}, 15_000);

// --- Model loading ---
let loadingPromise = null;

async function ensureModelLoaded({ warmup = false } = {}) {
  if (modelState.status === "ready") return;
  if (loadingPromise) return loadingPromise;

  loadingPromise = (async () => {
    modelState.status = "loading";
    modelState.error = null;
    downloadTracker.clear();
    broadcastState();

    if (hasWebGpu === null) {
      const probe = await workerCall({ type: "probe" });
      hasWebGpu = Boolean(probe.webgpu);
      workerThreads = probe.threads || 1;
    }

    const { device, dtype } = resolveModelConfig(cfg, hasWebGpu);
    modelState.note = cfg.device === "webgpu" && !hasWebGpu ? "WebGPU unavailable on this device — using WASM (CPU)." : null;

    try {
      const loaded = await workerCall({ type: "load", device, dtype });
      modelState.device = loaded.device;
      modelState.dtype = loaded.dtype;
    } catch (err) {
      if (device !== "webgpu") throw err;
      console.warn("[Timbre] WebGPU failed, falling back to WASM:", err);
      modelState.note = `WebGPU failed (${shortError(err)}) — using WASM (CPU).`;
      downloadTracker.clear();
      broadcastState();
      const fallbackDtype = cfg.dtype === "auto" ? "q8" : dtype;
      const loaded = await workerCall({ type: "load", device: "wasm", dtype: fallbackDtype });
      modelState.device = loaded.device;
      modelState.dtype = loaded.dtype;
      hasWebGpu = false;
    }

    modelState.status = "ready";
    modelState.progress = { ...modelState.progress, pct: 100 };
    broadcastState();

    if (warmup && !activeSession) {
      workerCall({ type: "generate", epoch: -1, text: "Ready.", options: { voice: cfg.voice, speed: 1 } }).catch(() => {});
    }
  })();

  try {
    await loadingPromise;
  } catch (err) {
    modelState.status = "error";
    modelState.error = shortError(err);
    broadcastState();
    throw err;
  } finally {
    loadingPromise = null;
  }
}

async function reloadModel() {
  if (loadingPromise) await loadingPromise.catch(() => {});
  endPlayback("stopped");
  try {
    await workerCall({ type: "dispose" });
  } catch {}
  modelState.status = "unloaded";
  modelState.device = null;
  modelState.dtype = null;
  hasWebGpu = null;
  await ensureModelLoaded();
}

// --- Web Audio output ---
let audioCtx = null;
let masterGain = null;

function getAudioContext() {
  if (!audioCtx) {
    audioCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
    masterGain = audioCtx.createGain();
    masterGain.connect(audioCtx.destination);
  }
  masterGain.gain.value = cfg.volume ?? 1;
  return audioCtx;
}

// --- Playback session & adaptive prebuffer queue ---
const WEBGPU_BASE_CLAUSE_CHARS = 165; // ~27 MB peak tensor at 1.0x (safely below ORT WebGPU's 32 MB bucket cliff)
const WEBGPU_MAX_CLAUSE_CHARS = 340; // Hard cap even at 2.0x speed
const WASM_MAX_CLAUSE_CHARS = 400; // Fits comfortably inside Kokoro's 509-token context window
const WEBGPU_HIGH_SEC = 150; // Deep RAM buffer (~2.5 min ≈ 14 MB) so GPU stays 100% idle while scrolling
const WEBGPU_HIGH_ITEMS = 24;
const WEBGPU_LOW_SEC = 45; // Hysteresis wake-up mark (~105s of 0%-GPU headroom after each refill)
const WEBGPU_SCROLL_FLOOR_SEC = 6.0; // Defer & preempt WebGPU while scrolling down to 6s safety floor
const WEBGPU_INTER_CHUNK_GAP_MS = 220; // Compositor breathing room between background WebGPU chunks
const WEBGPU_STAGE_YIELD_MS = 24; // Brief inter-stage yield inside worker during background refills

function webGpuClauseCap(speed = cfg.speed) {
  const s = Math.max(0.5, Math.min(2.0, Number(speed) || 1.0));
  return Math.max(95, Math.min(WEBGPU_MAX_CLAUSE_CHARS, Math.round(WEBGPU_BASE_CLAUSE_CHARS * s)));
}

let activeSession = null;
let synthEpoch = 0;
let rollingRtf = null; // EMA of steady-state synthesis ms / audio ms
const audioCache = new Map();
let userScrolling = false;
let scrollSafetyTimer = null;
let scrollDeferTimer = null;
let gapWakeFn = null;
let lastGpuGatePaused = false;
let lastGpuStageYieldMs = 0;

function currentBufferedSec() {
  return activeSession?.started && audioCtx ? Math.max(0, activeSession.playhead - audioCtx.currentTime) : 0;
}

function wakeInterChunkGap() {
  if (gapWakeFn) {
    const fn = gapWakeFn;
    gapWakeFn = null;
    fn();
  }
}

function waitCompositorGap(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (gapWakeFn === done) gapWakeFn = null;
      resolve();
    }, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    gapWakeFn = done;
  });
}

function resetGpuGate() {
  lastGpuGatePaused = false;
  lastGpuStageYieldMs = 0;
  worker.postMessage({ type: "gpuGate", paused: false, stageYieldMs: 0 });
}

function syncGpuGate() {
  if (modelState.device !== "webgpu") return;
  const buf = currentBufferedSec();
  const shouldPause = Boolean(activeSession?.started && userScrolling && buf >= WEBGPU_SCROLL_FLOOR_SEC);
  const stageYieldMs = activeSession?.started && buf >= 10.0 ? WEBGPU_STAGE_YIELD_MS : 0;
  const maxPauseMs = shouldPause ? Math.max(800, Math.min(10_000, Math.round((buf - 5.2) * 1000))) : 0;
  if (shouldPause !== lastGpuGatePaused || stageYieldMs !== lastGpuStageYieldMs) {
    lastGpuGatePaused = shouldPause;
    lastGpuStageYieldMs = stageYieldMs;
    worker.postMessage({ type: "gpuGate", paused: shouldPause, stageYieldMs, maxPauseMs });
  }
}

function armScrollFloorTimer(buf) {
  if (scrollDeferTimer) clearTimeout(scrollDeferTimer);
  const delayMs = Math.max(250, Math.round((buf - (WEBGPU_SCROLL_FLOOR_SEC - 0.5)) * 1000));
  scrollDeferTimer = setTimeout(() => {
    scrollDeferTimer = null;
    syncGpuGate();
    pumpQueue();
  }, delayMs);
}

function setScrollActivity(active) {
  if (scrollSafetyTimer) {
    clearTimeout(scrollSafetyTimer);
    scrollSafetyTimer = null;
  }
  if (active) {
    userScrolling = true;
    wakeInterChunkGap();
    syncGpuGate();
    const buf = currentBufferedSec();
    if (modelState.device === "webgpu" && activeSession?.started && buf >= WEBGPU_SCROLL_FLOOR_SEC) {
      armScrollFloorTimer(buf);
    }
    // Auto-clear after 4.5s if the tab closes before sending active:false (content script sends heartbeats while scrolling)
    scrollSafetyTimer = setTimeout(() => {
      scrollSafetyTimer = null;
      userScrolling = false;
      syncGpuGate();
      pumpQueue();
    }, 4500);
  } else {
    userScrolling = false;
    if (scrollDeferTimer) {
      clearTimeout(scrollDeferTimer);
      scrollDeferTimer = null;
    }
    syncGpuGate();
    pumpQueue();
  }
}

function currentVoiceSignature() {
  const blend = cfg.blendVoice && cfg.blendVoice !== "none" ? `+${cfg.blendVoice}:${cfg.blendRatio}` : "";
  const citeFlag = cfg.skipCitations === false ? ":raw" : "";
  return `${cfg.voice}${blend}@${cfg.speed}${citeFlag}`;
}

function buildQueueItems(chunks, startIndex) {
  const isWebGpu = modelState.device === "webgpu";
  const maxChars = isWebGpu ? webGpuClauseCap(cfg.speed) : WASM_MAX_CLAUSE_CHARS;
  const queue = [];
  for (let ci = startIndex; ci < chunks.length; ci++) {
    const chunk = chunks[ci];
    const parts = splitClauses(chunk.text, maxChars);
    // Pin Kokoro's length-indexed voice style vector to the whole sentence length whenever a
    // long sentence splits, preventing timbre/pace jumps between clauses.
    const sentenceStyleIdx = parts.length > 1 ? Math.min(509, chunk.text.length) : null;
    for (let si = 0; si < parts.length; si++) {
      queue.push({
        chunkIdx: ci,
        subIdx: si,
        text: parts[si].text,
        charOffset: parts[si].charOffset,
        boundary: parts[si].boundary,
        isLastOfChunk: si === parts.length - 1,
        styleIndex: sentenceStyleIdx,
        kind: chunk.kind || "other",
        isBlockEnd: Boolean(chunk.isBlockEnd),
      });
    }
  }
  return queue;
}

function pauseBetweenItems(item) {
  return computePauseSec(item, cfg.speed);
}

// --- OS MediaSession integration ---
function syncMediaSession() {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
  try {
    if (!activeSession || activeSession.status === "stopped" || activeSession.status === "ended") {
      navigator.mediaSession.playbackState = "none";
      navigator.mediaSession.metadata = null;
      return;
    }
    navigator.mediaSession.playbackState = activeSession.status === "paused" ? "paused" : "playing";
    const narrator = VOICES[cfg.voice]?.name || "Timbre";
    navigator.mediaSession.metadata = new MediaMetadata({
      title: activeSession.title || "Timbre",
      artist: `${narrator} · ${activeSession.index + 1} / ${activeSession.chunks.length}`,
      album: "Timbre",
    });
  } catch {}
}

if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
  try {
    navigator.mediaSession.setActionHandler("play", () => resumePlayback());
    navigator.mediaSession.setActionHandler("pause", () => pausePlayback());
    navigator.mediaSession.setActionHandler("previoustrack", () => jumpRelative(-1));
    navigator.mediaSession.setActionHandler("nexttrack", () => jumpRelative(+1));
    navigator.mediaSession.setActionHandler("stop", () => endPlayback("stopped"));
  } catch {}
}

function createSession({ tabId, chunks, startIndex, title }) {
  return {
    tabId,
    title: title || "",
    chunks,
    items: [],
    itemPos: 0,
    index: Math.min(Math.max(0, startIndex || 0), chunks.length - 1),
    status: "buffering",
    sources: new Map(),
    playhead: 0,
    generatedUpTo: -1,
    staged: [],
    prebufferTarget: 1,
    started: false,
    refilling: true,
    consecutiveErrors: 0,
    pumping: false,
    genStats: { genMs: 0, audioSec: 0 },
  };
}

function haltScheduledAudio() {
  if (!activeSession) return;
  for (const node of activeSession.sources.values()) {
    try {
      node.src.onended = null;
      node.src.stop();
    } catch {}
  }
  activeSession.sources.clear();
}

function endPlayback(reason = "stopped", notify = true) {
  if (!activeSession) return;
  markActive();
  userScrolling = false;
  wakeInterChunkGap();
  if (scrollSafetyTimer) {
    clearTimeout(scrollSafetyTimer);
    scrollSafetyTimer = null;
  }
  if (scrollDeferTimer) {
    clearTimeout(scrollDeferTimer);
    scrollDeferTimer = null;
  }
  synthEpoch++;
  lastGpuGatePaused = false;
  lastGpuStageYieldMs = 0;
  worker.postMessage({ type: "cancel", epoch: synthEpoch - 1 });
  haltScheduledAudio();
  const prev = activeSession;
  prev.status = reason;
  activeSession = null;
  audioCache.clear();
  if (notify) broadcastState({ endedSession: { tabId: prev.tabId, status: reason } });
}

async function beginPlayback(payload) {
  markActive();
  endPlayback("stopped", true);
  activeSession = createSession(payload);
  broadcastState();

  try {
    await ensureModelLoaded();
  } catch (err) {
    const tabId = activeSession?.tabId;
    activeSession = null;
    broadcastState({ endedSession: { tabId, status: "error" }, error: `Couldn't load the voice model: ${shortError(err)}` });
    return;
  }
  if (!activeSession) return;
  await restartFromChunk(activeSession.index, { prebuffer: Number(cfg.headStart) || 1 });
}

async function restartFromChunk(chunkIndex, { prebuffer = 1 } = {}) {
  if (!activeSession) return;
  markActive();
  wakeInterChunkGap();
  synthEpoch++;
  lastGpuGatePaused = false;
  lastGpuStageYieldMs = 0;
  worker.postMessage({ type: "cancel", epoch: synthEpoch - 1 });
  haltScheduledAudio();

  const ctx = getAudioContext();
  if (ctx.state === "suspended") await ctx.resume().catch(() => {});

  const s = activeSession;
  s.index = chunkIndex;
  s.items = buildQueueItems(s.chunks, chunkIndex);
  s.itemPos = 0;
  s.playhead = ctx.currentTime + 0.02;
  s.generatedUpTo = -1;
  s.staged = [];
  s.started = false;
  s.refilling = true;
  s.prebufferTarget = Math.max(1, Math.min(prebuffer, (cfg.lookahead ?? 3) + 1, s.items.length));
  s.genStats = { genMs: 0, audioSec: 0 };
  s.status = "buffering";
  broadcastState();
  pumpQueue();
}

async function synthesizeItem(itemIdx, myEpoch) {
  const item = activeSession.items[itemIdx];
  const cacheKey = `${item.chunkIdx}:${item.subIdx}:${item.text.length}|${currentVoiceSignature()}`;
  const cached = audioCache.get(cacheKey);
  if (cached) return { audio: cached.audio, words: cached.words, ms: 0 };

  if (modelState.status !== "ready") await ensureModelLoaded();
  const res = await workerCall({
    type: "generate",
    epoch: myEpoch,
    text: item.text,
    options: {
      voice: cfg.voice,
      speed: cfg.speed,
      blendVoice: cfg.blendVoice,
      blendRatio: cfg.blendRatio,
      skipCitations: cfg.skipCitations !== false,
      isFinal: item.isLastOfChunk,
      styleIndex: item.styleIndex ?? null,
    },
  });

  const stored = { audio: res.audio, words: res.words || [] };
  audioCache.set(cacheKey, stored);
  if (activeSession) {
    for (const k of audioCache.keys()) {
      if (Number(k.split(":")[0]) < activeSession.index - 1) audioCache.delete(k);
    }
  }
  return { audio: stored.audio, words: stored.words, ms: res.ms || 0 };
}

async function pumpQueue() {
  if (!activeSession || activeSession.pumping) return;
  activeSession.pumping = true;
  const s = activeSession;
  const myEpoch = synthEpoch;

  const commitStaged = () => {
    for (const item of s.staged) enqueueAudioNode(item.idx, item.audio, item.words);
    s.staged = [];
    s.started = true;
  };

  try {
    while (activeSession === s && synthEpoch === myEpoch) {
      const nextIdx = s.generatedUpTo + 1;
      const bufferedSec = currentBufferedSec();
      const lookahead = Math.max(1, Number(cfg.lookahead) || 3);
      const isWebGpu = modelState.device === "webgpu";
      const highItems = isWebGpu ? Math.max(lookahead, WEBGPU_HIGH_ITEMS) : lookahead;
      const maxAheadSec = isWebGpu ? WEBGPU_HIGH_SEC : Math.max(24, lookahead * 8);

      if (nextIdx >= s.items.length) {
        if (s.staged.length) commitStaged();
        break;
      }

      if (s.started) {
        const queuedAhead = nextIdx - s.itemPos;
        if (queuedAhead > highItems || bufferedSec >= maxAheadSec) {
          if (isWebGpu) s.refilling = false;
          if (s.staged.length) commitStaged();
          break;
        }
        // WebGPU deep hysteresis: stay 100% idle on GPU until buffer drains below low-water mark (45s or <=3 clauses)
        if (isWebGpu && !s.refilling) {
          if (bufferedSec < WEBGPU_LOW_SEC || queuedAhead <= 3) {
            s.refilling = true;
          } else {
            break;
          }
        }
        // Defer WebGPU bursts while the user is scrolling as long as >= 6.0s of audio is buffered
        if (isWebGpu && userScrolling && bufferedSec >= WEBGPU_SCROLL_FLOOR_SEC) {
          syncGpuGate();
          armScrollFloorTimer(bufferedSec);
          break;
        }
      }

      syncGpuGate();

      let audio;
      let words = [];
      try {
        const res = await synthesizeItem(nextIdx, myEpoch);
        audio = res.audio;
        words = res.words || [];
        if (activeSession === s && res.ms > 0) {
          const sec = audio.length / SAMPLE_RATE;
          s.genStats.genMs += res.ms;
          s.genStats.audioSec += sec;
          if (sec >= 1.5 && (s.started || nextIdx > 0)) {
            const sampleRtf = res.ms / 1000 / sec;
            rollingRtf = rollingRtf === null ? sampleRtf : rollingRtf * 0.65 + sampleRtf * 0.35;
          }
        }
        s.consecutiveErrors = 0;
      } catch (err) {
        if (err?.cancelled || activeSession !== s || synthEpoch !== myEpoch) return;
        console.warn("[Timbre] item synthesis failed:", nextIdx, err);
        s.consecutiveErrors++;
        if (s.consecutiveErrors >= 3) {
          const tabId = s.tabId;
          endPlayback("error", false);
          broadcastState({
            endedSession: { tabId, status: "error" },
            error: `Speech synthesis failed: ${shortError(err)}. Try Settings → Reload model or switch device to CPU.`,
          });
          return;
        }
        audio = new Float32Array(0);
      }

      if (activeSession !== s || synthEpoch !== myEpoch) return;
      s.generatedUpTo = nextIdx;
      s.staged.push({ idx: nextIdx, audio, words });

      // Adaptive zero-stutter time-budget prebuffer check
      if (!s.started && s.staged.length >= s.prebufferTarget && s.genStats.audioSec > 0) {
        const upcoming = s.items[nextIdx + 1];
        if (upcoming) {
          const observedRtf = s.genStats.genMs / 1000 / s.genStats.audioSec;
          const steadyRtf = rollingRtf ?? (modelState.device === "webgpu" ? 0.3 : 0.45);
          const effectiveRtf = Math.min(2.5, Math.max(0.25, s.staged.length === 1 ? Math.min(observedRtf, steadyRtf * 1.15) : observedRtf));
          const stagedSec = s.staged.reduce((acc, it) => acc + it.audio.length / SAMPLE_RATE, 0);
          const estNextSec = Math.max(1.2, upcoming.text.length / 15.5);
          const neededSec = estNextSec * effectiveRtf * 1.15;
          const cap = Math.min((cfg.lookahead ?? 2) + 1, s.items.length);
          if (stagedSec < neededSec && s.prebufferTarget < cap) {
            s.prebufferTarget = Math.min(cap, s.prebufferTarget + 1);
          }
        }
      }

      if (s.started || s.staged.length >= s.prebufferTarget) commitStaged();
      else broadcastState();

      // Inter-chunk compositor breathing room during WebGPU background refills so Chrome stays locked at high refresh rates
      if (isWebGpu && s.started && activeSession === s && synthEpoch === myEpoch && nextIdx + 1 < s.items.length) {
        const postBuf = currentBufferedSec();
        if (postBuf >= 5.0 && postBuf < maxAheadSec && !userScrolling) {
          await waitCompositorGap(postBuf >= 10.0 ? WEBGPU_INTER_CHUNK_GAP_MS : 100);
        }
      }
    }
  } finally {
    if (activeSession === s) {
      s.pumping = false;
      if (synthEpoch !== myEpoch) pumpQueue();
    }
  }
}

function enqueueAudioNode(itemIdx, samples, words = []) {
  const s = activeSession;
  const item = s.items[itemIdx];
  const ctx = getAudioContext();
  const gapSec = pauseBetweenItems(item);

  const buf = ctx.createBuffer(1, Math.max(1, samples.length), SAMPLE_RATE);
  if (samples.length) buf.copyToChannel(samples, 0);

  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(masterGain);

  const startAt = Math.max(s.playhead, ctx.currentTime + 0.005);
  const duration = buf.duration;
  s.sources.set(itemIdx, { src, startAt, duration, chunkIdx: item.chunkIdx, isLastOfChunk: item.isLastOfChunk, item, words });
  s.playhead = startAt + duration + gapSec;

  src.onended = () => {
    if (activeSession !== s || s.sources.get(itemIdx)?.src !== src) return;
    s.sources.delete(itemIdx);
    advanceAfterItem(itemIdx);
  };
  src.start(startAt);

  if (itemIdx === s.itemPos) {
    s.index = item.chunkIdx;
    s.status = ctx.state === "running" ? "playing" : "paused";
    broadcastState();
  }
}

function advanceAfterItem(finishedIdx) {
  const s = activeSession;
  if (!s) return;
  const next = finishedIdx + 1;
  if (next >= s.items.length) {
    markActive();
    userScrolling = false;
    wakeInterChunkGap();
    if (scrollSafetyTimer) {
      clearTimeout(scrollSafetyTimer);
      scrollSafetyTimer = null;
    }
    if (scrollDeferTimer) {
      clearTimeout(scrollDeferTimer);
      scrollDeferTimer = null;
    }
    resetGpuGate();
    s.status = "ended";
    activeSession = null;
    audioCache.clear();
    broadcastState({ endedSession: { tabId: s.tabId, status: "ended" } });
    return;
  }
  s.itemPos = next;
  s.index = s.items[next].chunkIdx;
  s.status = s.sources.has(next) ? (audioCtx?.state === "running" ? "playing" : "paused") : "buffering";
  broadcastState();
  pumpQueue();
}

async function pausePlayback() {
  if (!activeSession || !audioCtx) return;
  markActive();
  await audioCtx.suspend();
  activeSession.status = "paused";
  broadcastState();
}

async function resumePlayback() {
  if (!activeSession || !audioCtx) return;
  markActive();
  await audioCtx.resume();
  activeSession.status = activeSession.sources.has(activeSession.itemPos) ? "playing" : "buffering";
  broadcastState();
  pumpQueue();
}

function togglePlayback() {
  if (!activeSession) return;
  return activeSession.status === "paused" ? resumePlayback() : pausePlayback();
}

function jumpRelative(delta) {
  if (!activeSession) return;
  const target = Math.min(activeSession.chunks.length - 1, Math.max(0, activeSession.index + delta));
  if (audioCtx?.state === "suspended") audioCtx.resume().catch(() => {});
  restartFromChunk(target);
}

function jumpToChunk(index) {
  if (!activeSession) return;
  if (audioCtx?.state === "suspended") audioCtx.resume().catch(() => {});
  restartFromChunk(Math.min(activeSession.chunks.length - 1, Math.max(0, index)));
}

function applyVoiceSettingsChange({ speedChanged = false } = {}) {
  if (!activeSession) return;
  const s = activeSession;
  wakeInterChunkGap();
  synthEpoch++;
  lastGpuGatePaused = false;
  lastGpuStageYieldMs = 0;
  worker.postMessage({ type: "cancel", epoch: synthEpoch - 1 });

  const playingNow = s.sources.get(s.itemPos);
  for (const [idx, node] of [...s.sources]) {
    if (idx === s.itemPos) continue;
    try {
      node.src.onended = null;
      node.src.stop();
    } catch {}
    s.sources.delete(idx);
  }

  // On WebGPU, speed changes alter the safe output-duration clause cap, so rebuild upcoming chunks
  if (speedChanged && modelState.device === "webgpu" && s.items.length) {
    const curItem = s.items[s.itemPos];
    if (curItem) {
      let endOfCurChunk = s.itemPos;
      while (endOfCurChunk + 1 < s.items.length && s.items[endOfCurChunk + 1].chunkIdx === curItem.chunkIdx) {
        endOfCurChunk++;
      }
      const kept = s.items.slice(0, endOfCurChunk + 1);
      const rebuilt = buildQueueItems(s.chunks, curItem.chunkIdx + 1);
      s.items = kept.concat(rebuilt);
    }
  }

  const ctx = getAudioContext();
  const gap = playingNow ? pauseBetweenItems(playingNow.item) : computePauseSec({ isLastOfChunk: true }, cfg.speed);
  s.playhead = playingNow ? playingNow.startAt + playingNow.duration + gap : ctx.currentTime + 0.02;
  s.staged = [];
  s.started = true;
  s.refilling = true;
  s.generatedUpTo = playingNow ? s.itemPos : s.itemPos - 1;
  pumpQueue();
}

// --- Voice audition preview ---
let activePreview = null;

async function playPreview({ voice, text }) {
  markActive();
  await ensureModelLoaded();
  resetGpuGate();
  const sample = text || "Hi there! This is how I sound. Timbre reads any web page right here on your device.";
  const res = await workerCall({
    type: "generate",
    epoch: -1,
    text: sample,
    options: { voice: voice || cfg.voice, speed: cfg.speed, blendVoice: cfg.blendVoice, blendRatio: cfg.blendRatio },
  });

  if (activePreview) {
    try {
      activePreview.stop();
    } catch {}
  }

  const wasPlaying = activeSession && activeSession.status !== "paused" ? activeSession : null;
  if (wasPlaying) await pausePlayback();

  const pctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  const buf = pctx.createBuffer(1, Math.max(1, res.audio.length), SAMPLE_RATE);
  if (res.audio.length) buf.copyToChannel(res.audio, 0);

  const src = pctx.createBufferSource();
  src.buffer = buf;
  const g = pctx.createGain();
  g.gain.value = cfg.volume ?? 1;
  src.connect(g).connect(pctx.destination);
  src.onended = () => {
    pctx.close().catch(() => {});
    if (wasPlaying && activeSession === wasPlaying && activeSession.status === "paused") resumePlayback();
  };
  src.start();
  activePreview = src;
  return { ok: true, ms: res.ms };
}

// --- Cache helpers ---
async function getCacheInfo() {
  const out = { entries: 0, bytes: 0 };
  try {
    const store = await caches.open(CACHE_NAME);
    for (const req of await store.keys()) {
      const res = await store.match(req);
      if (!res) continue;
      out.entries++;
      const len = Number(res.headers.get("content-length"));
      out.bytes += len || (await res.clone().arrayBuffer()).byteLength;
    }
  } catch (err) {
    out.error = String(err);
  }
  return out;
}

async function clearModelCache() {
  endPlayback("stopped");
  try {
    await workerCall({ type: "dispose" });
  } catch {}
  modelState.status = "unloaded";
  modelState.device = null;
  modelState.dtype = null;
  await caches.delete(CACHE_NAME);
  broadcastState();
  return { ok: true };
}

// --- State snapshots ---
function buildSnapshot(extra) {
  const activeNode = activeSession?.sources?.get(activeSession.itemPos);
  const activeWords =
    activeNode?.words?.length && audioCtx
      ? {
          chunkIdx: activeNode.chunkIdx,
          charOffset: activeNode.item.charOffset || 0,
          elapsedMs: Math.round((audioCtx.currentTime - activeNode.startAt) * 1000),
          sentAt: Date.now(),
          words: activeNode.words,
        }
      : null;

  return {
    model: { ...modelState, webgpu: hasWebGpu, threads: workerThreads, idleUnload: Number(cfg.idleUnload) },
    session: activeSession
      ? {
          tabId: activeSession.tabId,
          title: activeSession.title,
          index: activeSession.index,
          total: activeSession.chunks.length,
          status: activeSession.status,
          text: activeSession.chunks[activeSession.index]?.text || "",
          preparing: !activeSession.started ? { ready: activeSession.staged.length, target: activeSession.prebufferTarget } : null,
          activeWords,
        }
      : null,
    settings: { voice: cfg.voice, speed: cfg.speed },
    ...extra,
  };
}

function broadcastState(extra) {
  syncMediaSession();
  chrome.runtime.sendMessage({ target: "background", type: "state", state: buildSnapshot(extra) }).catch(() => {});
}

let throttleId = null;
function scheduleBroadcast() {
  if (throttleId) return;
  throttleId = setTimeout(() => {
    throttleId = null;
    broadcastState();
  }, 120);
}

// --- Message dispatch ---
async function handleCommand(msg) {
  switch (msg.type) {
    case "settings": {
      const prev = cfg;
      cfg = { ...DEFAULT_SETTINGS, ...msg.settings };
      if (masterGain) masterGain.gain.value = cfg.volume ?? 1;
      const hwChanged = prev.device !== cfg.device || prev.dtype !== cfg.dtype;
      const voiceChanged =
        prev.voice !== cfg.voice ||
        prev.speed !== cfg.speed ||
        prev.blendVoice !== cfg.blendVoice ||
        prev.blendRatio !== cfg.blendRatio ||
        prev.skipCitations !== cfg.skipCitations;
      if (hwChanged && modelState.status !== "unloaded") await reloadModel();
      else if (voiceChanged) applyVoiceSettingsChange({ speedChanged: prev.speed !== cfg.speed });
      broadcastState();
      return;
    }
    case "preload":
      if (msg.settings) cfg = { ...DEFAULT_SETTINGS, ...msg.settings };
      markActive();
      ensureModelLoaded({ warmup: true }).catch(() => {});
      return;
    case "unload":
      if (activeSession) throw new Error("Cannot unload model while reading");
      await unloadModel("manual");
      return;
    case "play":
      if (msg.settings) cfg = { ...DEFAULT_SETTINGS, ...msg.settings };
      await beginPlayback(msg);
      return;
    case "pause":
      return pausePlayback();
    case "resume":
      return resumePlayback();
    case "toggle":
      return togglePlayback();
    case "stop":
      return endPlayback("stopped");
    case "next":
      return jumpRelative(+1);
    case "prev":
      return jumpRelative(-1);
    case "seekTo":
      return jumpToChunk(msg.index);
    case "scrollActivity":
      setScrollActivity(Boolean(msg.active));
      return;
    case "getState":
      return buildSnapshot();
    case "preview":
      return playPreview(msg);
    case "cacheInfo":
      return getCacheInfo();
    case "clearCache":
      return clearModelCache();
    case "reloadModel":
      markActive();
      return reloadModel();
    case "ping":
      return "pong";
    default:
      throw new Error(`Unknown offscreen command: ${msg.type}`);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== MSG_TARGET) return false;
  handleCommand(msg)
    .then((result) => sendResponse({ ok: true, result }))
    .catch((err) => sendResponse({ ok: false, error: shortError(err) }));
  return true;
});

chrome.runtime.sendMessage({ target: "background", type: "offscreenReady" }).catch(() => {});
