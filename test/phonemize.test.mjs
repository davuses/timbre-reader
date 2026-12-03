import assert from "node:assert/strict";
import fs from "node:fs";
import zlib from "node:zlib";
import { setLexiconLoader, phonemize, phonemizeWithWords } from "../src/engine/phonemize.js";

const usLexicon = JSON.parse(zlib.gunzipSync(fs.readFileSync(new URL("../src/engine/lexicons/us.json.gz", import.meta.url))).toString());
const gbLexicon = JSON.parse(zlib.gunzipSync(fs.readFileSync(new URL("../src/engine/lexicons/gb.json.gz", import.meta.url))).toString());
setLexiconLoader(async (lang) => (lang === "gb" ? gbLexicon : usLexicon));

// Subset check against Kokoro's tokenizer vocabulary (src/engine/kokoro.js)
const KOKORO_VOCAB = new Set(
  '$ ;:,.!?—…"()“” \u0303ʣʥʦʨᵝꭧAIOQSTWYᵊabcdefghijklmnopqrstuvwxyzɑɐɒæβɔɕçɖðʤəɚɛɜɟɡɥɨɪʝɯɰŋɳɲɴøɸθœɹɾɻʁɽʂʃʈʧʊʋʌɣɤχʎʒʔˈˌːʰʲ↓→↗↘ᵻ'.split(
    "",
  ),
);

function assertWordSpansValid(text, { phonemes, wordSpans }) {
  let prevPsEnd = 0;
  let prevCharEnd = 0;
  for (const w of wordSpans) {
    assert.ok(w.charStart >= prevCharEnd && w.charEnd > w.charStart && w.charEnd <= text.length, `bad charSpan in "${text}"`);
    assert.ok(w.psStart >= prevPsEnd && w.psEnd > w.psStart && w.psEnd <= phonemes.length, `bad psSpan in "${text}"`);
    const seg = phonemes.slice(w.psStart, w.psEnd);
    assert.equal(seg, seg.trim(), `wordSpan "${text.slice(w.charStart, w.charEnd)}" has leading/trailing space: ${JSON.stringify(seg)}`);
    prevPsEnd = w.psEnd;
    prevCharEnd = w.charEnd;
  }
  for (const ch of phonemes) {
    assert.ok(KOKORO_VOCAB.has(ch), `non-Kokoro phoneme char ${JSON.stringify(ch)} in "${phonemes}" (from "${text}")`);
  }
}

async function check(text, expectedSubstr, lang = "a") {
  const res = await phonemizeWithWords(text, lang);
  assertWordSpansValid(text, res);
  if (expectedSubstr instanceof RegExp) {
    assert.match(res.phonemes, expectedSubstr, `[${lang}] "${text}" => "${res.phonemes}"`);
  } else {
    assert.ok(res.phonemes.includes(expectedSubstr), `[${lang}] "${text}" expected "${expectedSubstr}" in "${res.phonemes}"`);
  }
  return res;
}

// 1. FT regression sentences (US + currency shorthands + exact wordSpans alignment)
{
  const s1 =
    "Building Berkshire Hathaway into a $1.2tn conglomerate with businesses spanning an underwear brand, an auto insurer and a US railroad required a specific skill: dealmaking.";
  const r1Us = await check(s1, "wˈʌn pˈYnt tˈu tɹˈɪljən dˈɑləɹz", "a");
  assert.ok(r1Us.phonemes.includes("ɐ jˌuˈɛs ɹˈAlɹˌOd"), r1Us.phonemes);
  assert.ok(!r1Us.phonemes.includes("ˌʌs"), "US must not be pronounced as 'us'");

  const r1Gb = await check(s1, "tɹˈɪljən dˈɒləz", "b");
  assert.ok(r1Gb.phonemes.includes("ɐ jˌuːˈɛs ɹˈAlɹQd"), r1Gb.phonemes);

  const s2 =
    "Over more than six decades at the helm of Berkshire, Warren Buffett made dozens of major acquisitions, from a $500mn deal for a maker of rubber ducks to the $44bn purchase of railroad operator BNSF.";
  const r2 = await check(s2, "fˈIv hˈʌndɹɪd mˈɪljᵊn dˈɑləɹz", "a");
  assert.ok(r2.phonemes.includes("fˈɔɹTi fˈɔɹ bˈɪljən dˈɑləɹz"), r2.phonemes);

  // Verify zero alignment drift after "500" (hˈʌndɹɪd space insertion)
  const spanMap = new Map(r2.wordSpans.map((w) => [s2.slice(w.charStart, w.charEnd), r2.phonemes.slice(w.psStart, w.psEnd)]));
  assert.equal(spanMap.get("$500mn"), "fˈIv hˈʌndɹɪd mˈɪljᵊn dˈɑləɹz");
  assert.equal(spanMap.get("deal"), "dˈil");
  assert.equal(spanMap.get("$44bn"), "fˈɔɹTi fˈɔɹ bˈɪljən dˈɑləɹz");
  assert.equal(spanMap.get("BNSF"), "bˌiˌɛnˌɛsˈɛf");
}

// 2. ALL-CAPS initialisms vs shouting / headline negative guards
await check("US", "jˌuˈɛs", "a");
await check("US", "jˌuːˈɛs", "b");
await check("US's allies", "jˌuˈɛsᵻz", "a");
await check("US's allies", "jˌuːˈɛsɪz", "b");
await check("US, UK, and EU", "jˌuˈɛs, jˌukˈA, ænd ˌijˈu", "a");
await check("US GDP", "jˌuˈɛs ʤˌidˌipˈi", "a");
await check("US IPOs", "jˌuˈɛs ˌIpˌiˈOz", "a");
await check("the IT department", "ði ˌItˈi", "a");
await check("show your ID", "ˌIdˈi", "a");
await check("IDs required", "ˌIdˈiz", "a");
await check("an OS update", "ˌOˈɛs", "a");
await check("in LA today", "ˌɛlˈA", "a");
await check("the ER doctor", "ði ˌiˈɑɹ", "a");
await check("IPO", "ˌIpˌiˈO", "a");
await check("IMF", "ˌIˌɛmˈɛf", "a");
await check("FAQ", "ˌɛfˌAkjˈu", "a");
await check("ETA", "ˌitˌiˈA", "a");
await check("LEDs", "ˌɛlˌidˈiz", "a");
await check("ASML", "ˌAˌɛsˌɛmˈɛl", "a");
await check("Huawei", "hwˈɑwˌA", "a");
await check("9 AM", "nˈIn ˈA ˈɛm", "a");
await check("10:30 PM", "tˈɛn θˈɜɹTi pˈi ˈɛm", "a");
await check("400 AD", "fˈɔɹ hˈʌndɹɪd ˈA dˈi", "a");
await check("50 BC", "fˈɪfti bˈi sˈi", "a");

// Negative guards: ALL-CAPS shouting/headlines must NOT trigger mixed-case initialisms
await check("JOIN US TODAY", "ʤˈYn ˌʌs tədˈA", "a");
await check("HOW IT WORKS", "hˌW ɪt wˈɜɹks", "a");
await check("DON'T MISS IT", "mˈɪs ɪt", "a");
await check("I AM HERE", "ˈI æm hˈɪɹ", "a");
await check("AN AD FOR COFFEE", "æn ˈæd", "a");

// 3. Dropped symbols (%, &, €, ¥, °, C++, C#, .NET, .5)
await check("50%", "fˈɪfti pəɹsˈɛnt", "a");
await check("3.5%", "θɹˈi pˈYnt fˈIv pəɹsˈɛnt", "a");
await check("M&A", "ˈɛm ænd ˈA", "a");
await check("R&D", "ˈɑɹ ænd dˈi", "a");
await check("S&P 500", "ˈɛs ænd pˈi fˈIv hˈʌndɹɪd", "a");
await check("AT&T", "ˈA tˈi ænd tˈi", "a");
await check("Q&A", "kjˈu ænd ˈA", "a");
await check("Johnson & Johnson", "ʤˈɑnsᵊn ænd ʤˈɑnsᵊn", "a");
await check("30°C", "θˈɜɹTi dəɡɹˈiz sˈɛlsiəs", "a");
await check("72°F", "sˈɛvənti tˈu dəɡɹˈiz fˈɛɹənhˌIt", "a");
await check("-5°C", "mˈInəs fˈIv dəɡɹˈiz sˈɛlsiəs", "a");
await check("C++", "sˈi plˈʌs plˈʌs", "a");
await check("C#", "sˈi ʃˈɑɹp", "a");
await check(".NET", "dˈɑt nˈɛt", "a");
await check(".5", "pˈYnt fˈIv", "a");

// 4. Currency shorthands, spelled-out lookahead, and negative guards
await check("$50m", "fˈɪfti mˈɪljᵊn dˈɑləɹz", "a");
await check("$100k", "wˈʌn hˈʌndɹɪd θˈWzᵊnd dˈɑləɹz", "a");
await check("$1.5B", "wˈʌn pˈYnt fˈIv bˈɪljən dˈɑləɹz", "a");
await check("$3.5 billion", "θɹˈi pˈYnt fˈIv bˈɪljən dˈɑləɹz", "a");
await check("$1,200.50", "wˈʌn θˈWzənd tˈu hˈʌndɹɪd dˈɑləɹz ænd fˈɪfti sˈɛnts", "a");
await check("$1.00", "wˈʌn dˈɑləɹ.", "a");
await check("£1.2bn", "wˈʌn pˈYnt tˈu bˈɪljən pˈWndz", "a");
await check("€500m", "fˈIv hˈʌndɹɪd mˈɪljᵊn jˈʊɹOz", "a");
await check("¥100bn", "wˈʌn hˈʌndɹɪd bˈɪljən jˈɛn", "a");
await check("US$500m", "fˈIv hˈʌndɹɪd mˈɪljᵊn jˌuˈɛs dˈɑləɹz", "a");
// Negative guards: bare "5m" is not million, and "$3.5. Millions" must not cross punctuation
{
  const r5m = await check("5m tall", "fˈIv ˈɛm tˈɔl", "a");
  assert.ok(!r5m.phonemes.includes("mˈɪlj"), "bare 5m must not expand to million");
  await check("It cost $3.5. Millions agreed.", "θɹˈi dˈɑləɹz ænd fˈɪfti sˈɛnts. mˈɪljənz", "a");
}

// 5. Decades, Roman numerals, abbreviations, and contextual "A"
await check("1990s", "nˈIndin nˈIndiz", "a");
await check("2020s", "twˈɛnti twˈɛntiz", "a");
await check("1900s", "nˈIndin hˈʌndɹədz", "a");
await check("2000s", "tˈu θˈWzəndz", "a");
await check("'90s", "nˈIndiz", "a");

await check("World War II", "wˈɜɹld wˈɔɹ tˈu", "a");
await check("Chapter IV", "ʧˈæptəɹ fˈɔɹ", "a");
await check("Henry VIII", "hˈɛnɹi ði ˈAθ", "a");
await check("Elizabeth II", "əlˈɪzəbəθ ðə sˈɛkənd", "a");
await check("an IV drip", "æn ˈI vˈi dɹˈɪp", "a");
await check("Model X", "mˈɑdᵊl ˈɛks", "a");
await check("Vitamin D", "vˈIɾəmən dˈi", "a");

await check("Apple vs. Samsung", "ˈæpᵊl vˈɜɹsəs sˈæmsʌŋ", "a");
await check("Jr.", "ʤˈunjəɹ", "a");
await check("Sr.", "sˈinjəɹ", "a");
await check("No. 1", "nˈʌmbəɹ wˈʌn", "a");
await check("No. I won't.", "nˈO. ˈI wOnt", "a");
await check("St. Louis", "sˈAnt lˈui", "a");
await check("Main St.", "mˈAn stɹˈit", "a");
await check("St. James St.", "sˈAnt ʤˈAmz stɹˈit", "a");
await check("U.S. economy", "jˈu ˈɛs ikˈɑnəmi", "a");
await check("U.K. banks", "jˈu kˈA bˈæŋks", "a");
await check("Ph.D.", "pˈi ˈAʧ dˈi", "a");
await check("9 a.m.", "nˈIn ˈA ˈɛm", "a");
await check("Apple Inc. announced", "ˈæpᵊl ˈɪŋk ənˈWnst", "a");

await check("A new era", "ɐ nˈu ˈɛɹə", "a");
await check("A US railroad", "ɐ jˌuˈɛs ɹˈAlɹˌOd", "a");
await check("Grade A", "ɡɹˈAd ˈA", "a");
await check("Series A funding", "sˈɪɹiz ˈA fˈʌndɪŋ", "a");
await check("Option A, or B", "ˈɑpʃən ˈA, ɔɹ bˈi", "a");
await check("A and B", "ˈA ænd bˈi", "a");

// 6. Direct phonemize() fallback parity
{
  const p = await phonemize("US revenue rose 50% to $1.2tn in the 1990s.", "a");
  assert.ok(p.includes("jˌuˈɛs"), p);
  assert.ok(p.includes("fˈɪfti pəɹsˈɛnt"), p);
  assert.ok(p.includes("wˈʌn pˈYnt tˈu tɹˈɪljən dˈɑləɹz"), p);
  assert.ok(p.includes("nˈIndin nˈIndiz"), p);
}

console.log("phonemize tests passed");
