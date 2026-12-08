// Dedicated synthesis Web Worker hosting Kokoro-82M via onnxruntime-web.
import { KokoroEngine } from "../engine/kokoro.js";

const extRoot = new URL("../", self.location.href).href;

const engine = new KokoroEngine({
  loadVoice: async (voiceId) => {
    const res = await fetch(new URL(`voices/${voiceId}.bin`, extRoot));
    if (!res.ok) throw new Error(`Bundled voice "${voiceId}" missing (HTTP ${res.status})`);
    return res.arrayBuffer();
  },
  loadLexicon: async (langKey) => {
    const res = await fetch(new URL(`lexicons/${langKey}.json.gz`, extRoot));
    if (!res.ok) throw new Error(`Bundled lexicon "${langKey}" missing (HTTP ${res.status})`);
    const decoded = res.body.pipeThrough(new DecompressionStream("gzip"));
    return new Response(decoded).json();
  },
  wasmPaths: new URL("ort/", extRoot).href,
});

let activeLoad = null;
let synthChain = Promise.resolve();
const abortedEpochs = new Set();

// Mid-inference WebGPU stage-boundary preemption & compositor yield gate.
// Kokoro-82M WebGPU executes in multiple GPU stages separated by GPUBuffer.mapAsync() readbacks.
// Holding the already-resolved mapAsync promise keeps the GPU queue 100% idle while the user
// scrolls, resuming seamlessly at the stage boundary without losing progress or corrupting state.
let gpuPaused = false;
let gpuStageYieldMs = 0;
let gpuPauseWaiters = [];
let gpuPauseWatchdog = null;

function setGpuGate(paused, { stageYieldMs = gpuStageYieldMs, maxPauseMs = 8000 } = {}) {
  gpuStageYieldMs = Math.max(0, Number(stageYieldMs) || 0);
  if (gpuPauseWatchdog) {
    clearTimeout(gpuPauseWatchdog);
    gpuPauseWatchdog = null;
  }
  gpuPaused = Boolean(paused);
  if (gpuPaused) {
    // Hard safety watchdog so an in-flight inference can never deadlock even if offscreen resets
    gpuPauseWatchdog = setTimeout(() => {
      gpuPauseWatchdog = null;
      setGpuGate(false, { stageYieldMs: gpuStageYieldMs });
    }, Math.max(500, Math.min(12_000, Number(maxPauseMs) || 8000)));
  } else if (gpuPauseWaiters.length) {
    const waiters = gpuPauseWaiters;
    gpuPauseWaiters = [];
    for (const fn of waiters) fn();
  }
}

if (typeof GPUBuffer !== "undefined" && !GPUBuffer.prototype.__timbrePreemptWrapped) {
  const origMapAsync = GPUBuffer.prototype.mapAsync;
  GPUBuffer.prototype.mapAsync = function (...args) {
    return origMapAsync.apply(this, args).then(async (res) => {
      if (gpuPaused) {
        await new Promise((resolve) => {
          if (!gpuPaused) resolve();
          else gpuPauseWaiters.push(resolve);
        });
      } else if (gpuStageYieldMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, gpuStageYieldMs));
      }
      return res;
    });
  };
  GPUBuffer.prototype.__timbrePreemptWrapped = true;
}

const send = (payload, transferList = []) => self.postMessage(payload, transferList);

async function handleLoad(req) {
  if (engine.ready && engine.device === req.device && engine.dtype === req.dtype) {
    send({ type: "loaded", id: req.id, device: engine.device, dtype: engine.dtype });
    return;
  }
  if (activeLoad) await activeLoad.catch(() => {});
  if (engine.ready) await engine.dispose();

  activeLoad = engine.load({
    device: req.device,
    dtype: req.dtype,
    progress: (info) => send({ type: "progress", id: req.id, progress: info }),
  });

  try {
    await activeLoad;
    send({ type: "loaded", id: req.id, device: engine.device, dtype: engine.dtype });
  } finally {
    activeLoad = null;
  }
}

self.onmessage = async ({ data: req }) => {
  try {
    switch (req.type) {
      case "probe": {
        const hasGpu = await KokoroEngine.webgpuAvailable();
        const threads = self.crossOriginIsolated ? navigator.hardwareConcurrency || 1 : 1;
        send({ type: "probe", id: req.id, webgpu: hasGpu, threads });
        break;
      }

      case "load":
        setGpuGate(false, { stageYieldMs: 0 });
        await handleLoad(req);
        break;

      case "gpuGate":
        setGpuGate(Boolean(req.paused), {
          stageYieldMs: req.stageYieldMs,
          maxPauseMs: req.maxPauseMs,
        });
        break;

      case "generate": {
        const { id, epoch, text, options } = req;
        synthChain = synthChain
          .then(async () => {
            if (abortedEpochs.has(epoch)) {
              send({ type: "cancelled", id });
              return;
            }
            const startMs = performance.now();
            const result = await engine.generate(text, options);
            const pcmCopy = result.audio.slice();
            send(
              {
                type: "audio",
                id,
                audio: pcmCopy,
                sampleRate: result.sampleRate,
                phonemes: result.phonemes,
                words: result.words,
                ms: Math.round(performance.now() - startMs),
              },
              [pcmCopy.buffer],
            );
          })
          .catch((err) => send({ type: "error", id, error: String(err?.message || err) }));
        break;
      }

      case "cancel":
        setGpuGate(false, { stageYieldMs: 0 });
        abortedEpochs.add(req.epoch);
        if (abortedEpochs.size > 64) {
          abortedEpochs.delete(abortedEpochs.values().next().value);
        }
        break;

      case "dispose":
        setGpuGate(false, { stageYieldMs: 0 });
        await engine.dispose();
        send({ type: "disposed", id: req.id });
        break;
    }
  } catch (err) {
    send({ type: "error", id: req.id, error: String(err?.message || err), fatal: req.type === "load" });
  }
};

send({ type: "ready" });
