// Audio utilities for 24 kHz mono float PCM synthesis output.
export const SAMPLE_RATE = 24000;

/**
 * Strip leading and trailing near-silence while keeping a short breathing pad
 * and reporting the exact leading trim offset in seconds (for word timestamp sync).
 */
export function trimSilenceWithOffset(samples, threshold = 0.01, padMs = 60) {
  const total = samples.length;
  if (!total) return { audio: samples.subarray(0, 0), trimStartSec: 0 };

  let first = 0;
  while (first < total && Math.abs(samples[first]) < threshold) first++;
  if (first === total) return { audio: samples.subarray(0, 0), trimStartSec: 0 };

  let last = total - 1;
  while (last > first && Math.abs(samples[last]) < threshold) last--;

  const padFrames = Math.round((SAMPLE_RATE * padMs) / 1000);
  const lo = Math.max(0, first - padFrames);
  const hi = Math.min(total, last + 1 + padFrames);
  return { audio: samples.slice(lo, hi), trimStartSec: lo / SAMPLE_RATE };
}

export function trimSilence(samples, threshold = 0.01, padMs = 60) {
  return trimSilenceWithOffset(samples, threshold, padMs).audio;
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
