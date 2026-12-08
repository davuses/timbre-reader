// Audio utilities for 24 kHz mono float PCM synthesis output.
export const SAMPLE_RATE = 24000;
export const TRIM_PAD_MS = 15;

// Empirically calibrated total audible silence targets at 1.0x speed (matching Kokoro's native
// internal pauses: comma ~320-370ms, strong punct ~370ms, sentence ~460ms, paragraph ~680ms,
// heading ~760ms). All targets scale proportionally as 1 / speed, minus the 2 * TRIM_PAD_MS
// breathing pad already present across every trimmed audio boundary.
const TARGET_SILENCE_1X = Object.freeze({
  space: 0.06,
  conjunction: 0.06,
  comma: 0.32,
  strong: 0.37,
  sentence: 0.46,
  paragraph: 0.68,
  heading: 0.76,
});

/**
 * Compute the exact Web Audio gap (seconds) to schedule after a synthesized queue item
 * so total audible silence (trimmed tail pad + scheduled gap + trimmed lead pad) stays
 * uniform across all boundary types and scales naturally with playback speed.
 */
export function computePauseSec(item, speed = 1.0) {
  const s = Math.max(0.5, Math.min(2.0, Number(speed) || 1.0));
  let target1x;
  if (!item?.isLastOfChunk) {
    const b = item?.boundary;
    if (b && Object.prototype.hasOwnProperty.call(TARGET_SILENCE_1X, b)) {
      target1x = TARGET_SILENCE_1X[b];
    } else {
      const trimmed = (item?.text || "").trimEnd().replace(/["'”’)\]]+$/, "");
      if (/[.!?…]$/.test(trimmed)) target1x = TARGET_SILENCE_1X.sentence;
      else if (/[;:—–]$/.test(trimmed)) target1x = TARGET_SILENCE_1X.strong;
      else if (trimmed.endsWith(",")) target1x = TARGET_SILENCE_1X.comma;
      else target1x = TARGET_SILENCE_1X.space;
    }
  } else if (item.kind === "heading") {
    target1x = TARGET_SILENCE_1X.heading;
  } else if (item.isBlockEnd) {
    target1x = TARGET_SILENCE_1X.paragraph;
  } else {
    target1x = TARGET_SILENCE_1X.sentence;
  }
  const padSec = (TRIM_PAD_MS * 2) / 1000;
  return Math.max(0, Number((target1x / s - padSec).toFixed(3)));
}

/**
 * Strip leading and trailing near-silence using a 10 ms sliding RMS energy window
 * (immune to isolated 1-sample tail clicks/pops that defeat peak-only trimmers),
 * keeping a short breathing pad with a 5 ms edge fade and reporting the exact
 * leading trim offset in seconds for word-timestamp alignment.
 */
export function trimSilenceWithOffset(samples, rmsThreshold = 0.008, padMs = TRIM_PAD_MS) {
  const total = samples.length;
  if (!total) return { audio: samples.subarray(0, 0), trimStartSec: 0 };

  const win = Math.min(total, Math.round((SAMPLE_RATE * 10) / 1000)); // 10 ms window (240 samples)
  const step = Math.max(1, Math.floor(win / 2)); // 5 ms hop
  const threshSq = rmsThreshold * rmsThreshold;

  const windowEnergySq = (start) => {
    const end = Math.min(total, start + win);
    let sum = 0;
    for (let i = start; i < end; i++) sum += samples[i] * samples[i];
    return sum / (end - start);
  };

  let first = -1;
  for (let pos = 0; pos < total; pos += step) {
    if (windowEnergySq(pos) >= threshSq) {
      first = pos;
      break;
    }
  }
  if (first < 0) return { audio: samples.subarray(0, 0), trimStartSec: 0 };

  let last = total;
  for (let pos = Math.max(0, total - win); pos >= first; pos -= step) {
    if (windowEnergySq(pos) >= threshSq) {
      last = Math.min(total, pos + win);
      break;
    }
  }

  const padFrames = Math.round((SAMPLE_RATE * padMs) / 1000);
  const lo = Math.max(0, first - padFrames);
  const hi = Math.min(total, last + padFrames);
  const out = samples.slice(lo, hi);

  // Short 5 ms linear fade on trimmed boundaries to avoid edge clicks
  const fade = Math.min(Math.round((SAMPLE_RATE * 5) / 1000), Math.floor(out.length / 4));
  if (fade > 1) {
    if (lo > 0) {
      for (let i = 0; i < fade; i++) out[i] *= i / fade;
    }
    if (hi < total) {
      for (let i = 0; i < fade; i++) out[out.length - 1 - i] *= i / fade;
    }
  }

  return { audio: out, trimStartSec: lo / SAMPLE_RATE };
}

export function trimSilence(samples, rmsThreshold = 0.008, padMs = TRIM_PAD_MS) {
  return trimSilenceWithOffset(samples, rmsThreshold, padMs).audio;
}

/** Encode mono float PCM (-1..1) into a standard 16-bit PCM RIFF/WAV ArrayBuffer. */
export function encodeWav(samples, sampleRate = SAMPLE_RATE) {
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buf);
  const putAscii = (offset, str) => {
    for (let i = 0; i < str.length; i++) dv.setUint8(offset + i, str.charCodeAt(i));
  };

  putAscii(0, "RIFF");
  dv.setUint32(4, 36 + dataBytes, true);
  putAscii(8, "WAVE");
  putAscii(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  putAscii(36, "data");
  dv.setUint32(40, dataBytes, true);

  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    dv.setInt16(44 + i * 2, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
  }
  return buf;
}
