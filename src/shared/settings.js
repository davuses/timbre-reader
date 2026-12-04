import { DEFAULT_VOICE } from "./voices.js";

const STORAGE_KEY = "settings";

export const DEFAULT_SETTINGS = Object.freeze({
  voice: DEFAULT_VOICE,
  blendVoice: "none",
  blendRatio: 0.5,
  speed: 1.0,
  volume: 1.0,
  device: "auto", // auto | webgpu | wasm
  dtype: "auto", // auto | fp32 | fp16 | q8 | q4 | q4f16
  idleUnload: 5, // minutes before unloading weights; 0 keeps model loaded
  highlight: true,
  wordHighlight: true,
  autoScroll: true,
  miniPlayer: true,
  extraction: "smart", // smart | all
  readCode: false,
  skipCitations: true,
  lookahead: 3,
  headStart: 1,
  sentenceGap: 0.16,
});

export async function getSettings() {
  const record = await chrome.storage.local.get(STORAGE_KEY);
  return { ...DEFAULT_SETTINGS, ...(record[STORAGE_KEY] || {}) };
}

export async function saveSettings(updates) {
  const merged = { ...(await getSettings()), ...updates };
  await chrome.storage.local.set({ [STORAGE_KEY]: merged });
  return merged;
}

export function onSettingsChanged(handler) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !changes[STORAGE_KEY]) return;
    handler({ ...DEFAULT_SETTINGS, ...(changes[STORAGE_KEY].newValue || {}) });
  });
}

/** Resolve "auto" device and quantization into concrete runtime settings. */
export function resolveModelConfig(cfg, hasWebGpu) {
  let device = cfg.device === "auto" ? (hasWebGpu ? "webgpu" : "wasm") : cfg.device;
  if (device === "webgpu" && !hasWebGpu) device = "wasm";
  const dtype = cfg.dtype === "auto" ? (device === "webgpu" ? "fp32" : "q8") : cfg.dtype;
  return { device, dtype };
}
