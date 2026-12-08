import assert from "node:assert/strict";
import { SAMPLE_RATE, TRIM_PAD_MS, trimSilenceWithOffset, computePauseSec } from "../src/engine/audio.js";

// 1. Pure silence returns empty audio
{
  const silent = new Float32Array(SAMPLE_RATE);
  const { audio, trimStartSec } = trimSilenceWithOffset(silent);
  assert.equal(audio.length, 0);
  assert.equal(trimStartSec, 0);
}

// 2. Single-sample click after 800 ms of trailing dead air MUST be ignored and trimmed
{
  const lead = Math.round(SAMPLE_RATE * 0.4); // 400 ms lead silence
  const speech = Math.round(SAMPLE_RATE * 0.5); // 500 ms speech
  const tail = Math.round(SAMPLE_RATE * 0.8); // 800 ms dead silence
  const buf = new Float32Array(lead + speech + tail);
  for (let i = 0; i < speech; i++) {
    buf[lead + i] = 0.08 * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE);
  }
  // Isolated 1-sample click near the end (would defeat naive peak trimmer!)
  buf[buf.length - 50] = 0.04;

  const { audio, trimStartSec } = trimSilenceWithOffset(buf);
  const durSec = audio.length / SAMPLE_RATE;
  assert.ok(trimStartSec >= 0.35 && trimStartSec <= 0.40, `unexpected trimStartSec=${trimStartSec}`);
  assert.ok(durSec >= 0.52 && durSec <= 0.60, `trailing dead air not trimmed! durSec=${durSec}`);
  // Edge fade guarantees boundaries start/end near zero (no click)
  assert.equal(audio[0], 0);
  assert.equal(audio[audio.length - 1], 0);
}

// 3. Soft trailing consonant (~0.015 amplitude) is preserved
{
  const buf = new Float32Array(SAMPLE_RATE);
  const start = Math.round(SAMPLE_RATE * 0.2);
  const end = Math.round(SAMPLE_RATE * 0.6);
  for (let i = start; i < end; i++) {
    buf[i] = 0.015 * Math.sin((2 * Math.PI * 2000 * i) / SAMPLE_RATE);
  }
  const { audio } = trimSilenceWithOffset(buf);
  const durSec = audio.length / SAMPLE_RATE;
  assert.ok(durSec >= 0.42 && durSec <= 0.48, `soft consonant clipped or untrimmed: durSec=${durSec}`);
}

// 4. Calibrated pause engine: monotonic hierarchy, pad subtraction, and 1/speed scaling
{
  const items = {
    space: { isLastOfChunk: false, boundary: "space", text: "with the statement" },
    comma: { isLastOfChunk: false, boundary: "comma", text: "know more than we can tell,”" },
    strong: { isLastOfChunk: false, boundary: "strong", text: "was carefully designed;" },
    sentence: { isLastOfChunk: true, boundary: "final", kind: "paragraph", isBlockEnd: false, text: "Done." },
    paragraph: { isLastOfChunk: true, boundary: "final", kind: "paragraph", isBlockEnd: true, text: "End of paragraph." },
    heading: { isLastOfChunk: true, boundary: "final", kind: "heading", isBlockEnd: true, text: "Introduction" },
  };
  const padSec = (TRIM_PAD_MS * 2) / 1000;
  for (const speed of [0.75, 1.0, 1.25, 1.5, 2.0]) {
    const p = Object.fromEntries(Object.entries(items).map(([k, v]) => [k, computePauseSec(v, speed)]));
    assert.ok(
      p.space < p.comma && p.comma < p.strong && p.strong < p.sentence && p.sentence < p.paragraph && p.paragraph < p.heading,
      `pause hierarchy inverted at speed=${speed}: ${JSON.stringify(p)}`,
    );
    // Total audible silence (scheduled gap + 2*TRIM_PAD_MS) scales cleanly as 1/speed
    assert.ok(Math.abs(p.sentence + padSec - 0.46 / speed) < 0.005, `sentence pause mismatch at ${speed}x: ${p.sentence}`);
    assert.ok(Math.abs(p.comma + padSec - 0.32 / speed) < 0.005, `comma pause mismatch at ${speed}x: ${p.comma}`);
  }
  // Fallback when boundary metadata is absent still classifies comma/semicolon/bare endings
  assert.equal(computePauseSec({ isLastOfChunk: false, text: "so-called “hallucinations,”" }, 1.0), computePauseSec(items.comma, 1.0));
  assert.equal(computePauseSec({ isLastOfChunk: false, text: "carefully designed;" }, 1.0), computePauseSec(items.strong, 1.0));
}

console.log("audio tests passed");
