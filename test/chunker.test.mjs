import { chunkText, splitSentences, splitClauses, toSpeechText } from "../src/shared/chunker.js";
import assert from "node:assert/strict";

const t1 = "Dr. Smith went to Washington. He arrived at 3.30 p.m. on Jan. 5th! Was it worth it? Yes. It really was, e.g. for the museums.";
const s1 = splitSentences(t1).map((s) => t1.slice(s.start, s.end));
console.log(s1);
assert.equal(s1[0], "Dr. Smith went to Washington.");
assert.equal(s1[1], "He arrived at 3.30 p.m. on Jan. 5th!");
assert.equal(s1[2], "Was it worth it?");
assert.equal(s1[3], "Yes.");
assert.equal(s1[4], "It really was, e.g. for the museums.");

const c1 = chunkText(t1);
console.log(c1.map((c) => c.text));
// 1 sentence = 1 chunk (never merges separate sentences so every period gets identical pause timing)
assert.equal(c1.length, 5);
assert.equal(c1[3].text, "Yes.");
assert.equal(c1[4].text, "It really was, e.g. for the museums.");
for (const c of c1) assert.equal(t1.slice(c.start, c.end), c.text);

// Long text gets split under the 400-char cap
const long = Array.from({ length: 60 }, (_, i) => `clause number ${i}`).join(", ") + ".";
const c2 = chunkText(long);
assert.ok(c2.length > 1);
for (const c of c2) {
  assert.ok(c.text.length <= 400, `chunk too long: ${c.text.length}`);
  assert.equal(long.slice(c.start, c.end), c.text);
}
console.log(`long text → ${c2.length} chunks, max ${Math.max(...c2.map((c) => c.text.length))} chars`);

// Quotes and closing brackets stay attached
const t3 = 'She said "Go away!" Then she left (quietly). The end';
const s3 = splitSentences(t3).map((s) => t3.slice(s.start, s.end));
console.log(s3);
assert.equal(s3[0], 'She said "Go away!"');
assert.equal(s3[1], "Then she left (quietly).");
assert.equal(s3[2], "The end");

// No chunk without letters/digits
assert.deepEqual(chunkText("... --- ***"), []);

assert.equal(toSpeechText("Heading text"), "Heading text.");
assert.equal(toSpeechText("Done!"), "Done!");
assert.equal(toSpeechText("  spaced   out  "), "spaced out.");

// WebGPU under-cliff clause splitting preserves exact charOffset and respects maxChars
{
  const longSent =
    "Modern browser rendering pipelines rely on tight synchronization between the main thread, compositor thread, and the GPU process; when a page scrolls smoothly at 165Hz, every frame must composite within 6ms without stalling on compute workloads.";
  const clauses = splitClauses(longSent, 140);
  assert.ok(clauses.length >= 2, "long sentence must split for WebGPU");
  for (const cl of clauses) {
    assert.ok(cl.text.length <= 146, `clause exceeded cap: ${cl.text.length}`);
    assert.equal(longSent.slice(cl.charOffset, cl.charOffset + cl.text.length), cl.text);
  }
  // Conjunction / whitespace fallback when there is no punctuation
  const noPunct =
    "The quick brown fox jumped smoothly across the wide valley while the morning mist drifted quietly over the river and into the forest beyond the ridge";
  const noPunctClauses = splitClauses(noPunct, 90);
  assert.ok(noPunctClauses.length >= 2);
  for (const cl of noPunctClauses) {
    assert.ok(cl.text.length <= 96, `unpunctuated clause exceeded cap: ${cl.text.length}`);
    assert.equal(noPunct.slice(cl.charOffset, cl.charOffset + cl.text.length), cl.text);
  }
  // Short sentence stays intact
  assert.deepEqual(splitClauses("Short sentence.", 140), [{ text: "Short sentence.", charOffset: 0, boundary: "final" }]);

  // Balanced split on multi-comma quoted sentence avoids tiny tails and keeps exact offsets
  const quotedComma =
    "Much of the popular conversation around large language models has focused on error, specifically so-called “hallucinations,” but capturing such errors at least requires and enables a type of understanding.";
  const qClauses = splitClauses(quotedComma, 155);
  assert.equal(qClauses.length, 2);
  assert.ok(qClauses[0].text.length >= 60 && qClauses[1].text.length >= 60, "clauses should be balanced");
  assert.equal(qClauses[0].boundary, "comma");
  assert.equal(qClauses[1].boundary, "final");
  assert.ok(/,["'”’)\]]*$/.test(qClauses[0].text), qClauses[0].text);
  for (const cl of qClauses) {
    assert.equal(quotedComma.slice(cl.charOffset, cl.charOffset + cl.text.length), cl.text);
  }
  // Closing quote immediately after comma (“hallucinations,”) is recognized as a valid split boundary
  const quoteBoundary =
    "Recent research around large language models often focuses on so-called “hallucinations,” but capturing such errors requires deeper analysis and careful evaluation.";
  const qbClauses = splitClauses(quoteBoundary, 120);
  assert.equal(qbClauses.length, 2);
  assert.equal(qbClauses[0].boundary, "comma");
  assert.ok(qbClauses[0].text.endsWith("“hallucinations,”"), qbClauses[0].text);

  // Polanyi regression: at WebGPU 1.0x cap (165 chars), splits ONCE cleanly at “tell,” — NEVER before "that" or "and"
  const polanyi =
    "Michael Polanyi famously opens “The Tacit Dimension” with the statement that people “know more than we can tell,” meaning that we often rely on embodied and practical understanding for activities or judgments.";
  const pClauses = splitClauses(polanyi, 165);
  assert.equal(pClauses.length, 2, `expected 2 clauses, got ${pClauses.length}`);
  assert.ok(pClauses[0].text.endsWith("“know more than we can tell,”"), pClauses[0].text);
  assert.equal(pClauses[0].boundary, "comma");
  assert.ok(pClauses[1].text.startsWith("meaning that we often rely"), pClauses[1].text);
  assert.equal(pClauses[1].boundary, "final");
  // At 1.3x WebGPU cap (215 chars) or WASM (400 chars), stays 1 single coherent unit
  assert.equal(splitClauses(polanyi, 215).length, 1);

  // Multi-sentence safety: sentence boundary takes priority over commas if ever passed together
  const twoSent =
    "This first short sentence ends right here. Meanwhile, the second sentence continues smoothly with a comma in the middle of a very long descriptive thought.";
  const twoParts = splitClauses(twoSent, 120);
  assert.equal(twoParts[0].boundary, "sentence");
  assert.equal(twoParts[0].text, "This first short sentence ends right here.");
}

console.log("chunker tests passed");
