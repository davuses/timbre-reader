import assert from "node:assert/strict";
import fs from "node:fs";
import zlib from "node:zlib";
import { setLexiconLoader, phonemize, phonemizeWithWords } from "../src/engine/phonemize.js";
import { segmentPinyin, detectOovPinyin, syllablesToEnglishKokoro } from "../src/engine/pinyin.js";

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

// 7. Mandarin Pinyin G2P, contextual Xi, and curated non-Pinyin romanizations (US + GB)
{
  // Possessive-safe Xi Jinping (straight & curly apostrophes, US & GB)
  const xiPossText = "It is part of leader Xi Jinping’s strategy.";
  const xiPossUs = await check(xiPossText, "ʃi ʤˈɪnpɪŋz", "a");
  const xiSpanMap = new Map(
    xiPossUs.wordSpans.map((w) => [xiPossText.slice(w.charStart, w.charEnd), xiPossUs.phonemes.slice(w.psStart, w.psEnd)]),
  );
  assert.equal(xiSpanMap.get("Xi"), "ʃi");
  assert.equal(xiSpanMap.get("Jinping’s"), "ʤˈɪnpɪŋz");
  assert.equal(xiSpanMap.get("strategy"), "stɹˈæɾəʤi");

  await check("Xi Jinping's policy", "ʃi ʤˈɪnpɪŋz", "a");
  await check("Xi Jinping’s policy", "ʃiː ʤˈɪnpɪŋz", "b");
  assert.ok((await phonemize("Xi Jinping's strategy", "a")).includes("ʃi ʤˈɪnpɪŋz"));
  assert.ok((await phonemize("Xi Jinping’s strategy", "b")).includes("ʃiː ʤˈɪnpɪŋz"));

  // Contextual Xi (titles including normalized Dr./Mr./Prof., verbs, Pinyin neighbor)
  await check("President Xi met Sarah Guo in Beijing.", "ʃi", "a");
  await check("President Xi met Sarah Guo in Beijing.", "ɡwˈO", "a");
  await check("President Xi met Sarah Guo in Beijing.", "ʃiː", "b");
  await check("President Xi met Sarah Guo in Beijing.", "ɡwˈQ", "b");
  await check("Dr. Xi spoke today.", "dˈɑktəɹ ʃi spˈOk", "a");
  await check("Mr. Xi's speech", "mˈɪstəɹ ʃiz", "a");
  await check("Xi said yes.", "ʃi sˈɛd", "a");
  assert.ok((await phonemize("President Xi met Sarah Guo.", "a")).includes("ʃi"));
  assert.ok((await phonemize("President Xi met Sarah Guo.", "a")).includes("ɡwˈO"));

  // Multi-syllable & single-syllable Pinyin names + -eng / Xiaoping / Xiaomi refinements
  await check("Deng Xiaoping visited Xi'an.", "dˈɛŋ ʃˌWpˈɪŋ", "a");
  await check("Deng Xiaoping visited Xi'an.", "ʃˈiɑn", "a");
  await check("Deng Xiaoping visited Xi’an.", "dˈɛŋ ʃˌWpˈɪŋ", "b");
  await check("Deng Xiaoping visited Xi’an.", "ʃˈiɑːn", "b");
  await check("Xiaomi launched a phone.", "ʃˈWmi", "a");
  await check("Xiaomi’s revenue rose.", "ʃˈWmiz", "a");
  await check("Zhang Yiming, Professor Liu, and Dr. Qian met.", "ʤˈɑŋ jˈimɪŋ", "a");
  await check("Zhang Yiming, Professor Liu, and Dr. Qian met.", "ljˈu", "a");
  await check("Zhang Yiming, Professor Liu, and Dr. Qian met.", "ʧjˈɛn", "a");
  await check("Kuo, Huo, and Zuo arrived.", "kwˈO", "a");
  await check("Kuo, Huo, and Zuo arrived.", "hwˈO", "a");
  await check("Kuo, Huo, and Zuo arrived.", "zwˈO", "a");
  await check("Guo's report", "ɡwˈOz", "a");
  assert.ok((await phonemize("Deng Xiaoping and Xiaomi", "a")).includes("dˈɛŋ ʃˌWpˈɪŋ"));
  assert.ok((await phonemize("Deng Xiaoping and Xiaomi", "a")).includes("ʃˈWmi"));

  // Curated non-Pinyin romanizations (US + GB + possessives)
  await check("Tsai, Hsieh, Hsu, Ng, and Cheung attended.", "tsˈI", "a");
  await check("Tsai, Hsieh, Hsu, Ng, and Cheung attended.", "ʃjˈɛ", "a");
  await check("Tsai, Hsieh, Hsu, Ng, and Cheung attended.", "ʃˈu", "a");
  await check("Tsai, Hsieh, Hsu, Ng, and Cheung attended.", "ˈɪŋ", "a");
  await check("Tsai, Hsieh, Hsu, Ng, and Cheung attended.", "ʧˈʌŋ", "a");
  await check("Hsu and Tsai's paper", "ʃˈuː", "b");
  await check("Hsu and Tsai's paper", "tsˈIz", "b");
  await check("Ng’s lecture", "ˈɪŋz", "a");

  // Negative & adversarial guards: Greek Xi, lexicon-first English collisions, non-Chinese names
  const greekXi = await check("The Greek letter Xi is uppercase.", "zI", "a");
  assert.ok(!greekXi.phonemes.includes("ʃi"), greekXi.phonemes);
  const lowerXi = await check("Let xi denote the variable.", "zI", "a");
  assert.ok(!lowerXi.phonemes.includes("ʃi"), lowerXi.phonemes);

  // Lexicon-first invariant: English words & existing Misaki Pinyin entries stay intact
  await check("Sun Microsystems and Long Island", "sˈʌn", "a");
  await check("Sun Microsystems and Long Island", "lˈɔŋ", "a");
  await check("Zhou and Chongqing and Nguyen", "ʤˈO", "a");
  await check("Zhou and Chongqing and Nguyen", "ʧˌʊŋʧˈɪŋ", "a");
  await check("Zhou and Chongqing and Nguyen", "wˈɪn", "a");

  // Direct unit checks on segmentPinyin & detectOovPinyin adversarial guards
  const isInUsDict = (w) =>
    Object.prototype.hasOwnProperty.call(usLexicon, w) ||
    Object.prototype.hasOwnProperty.call(usLexicon, w.toLowerCase());
  assert.deepEqual(segmentPinyin("Henan"), ["he", "nan"]);
  assert.deepEqual(segmentPinyin("Xi'an"), ["xi", "an"]);
  assert.equal(detectOovPinyin("Zhenya", "met", "today", isInUsDict), null);
  assert.equal(detectOovPinyin("Sean", "", "", isInUsDict), null);
  assert.equal(detectOovPinyin("Cano", "", "", isInUsDict), null);
  assert.equal(detectOovPinyin("Juana", "", "", isInUsDict), null);
  assert.equal(detectOovPinyin("Mateo", "", "", isInUsDict), null);
  assert.equal(detectOovPinyin("Cuomo", "", "", isInUsDict), null);
  assert.equal(detectOovPinyin("Tanaka", "", "", isInUsDict), null);
  assert.equal(detectOovPinyin("Zhukov", "", "", isInUsDict), null);
  assert.equal(detectOovPinyin("xiaomi", "", "", isInUsDict), null); // lowercase guard
  assert.equal(syllablesToEnglishKokoro(["deng"], false), "dˈɛŋ");
  assert.equal(syllablesToEnglishKokoro(["xiao", "ping"], false), "ʃˌWpˈɪŋ");
  assert.equal(syllablesToEnglishKokoro(["xiao", "mi"], false), "ʃˈWmi");
}

// 8. Heteronym disambiguation: "live" (verb /lɪv/ vs adjective/adverb /laɪv/)
{
  await check("Metaphors We Live By", "wi lˈɪv bI", "a");
  await check("Metaphors We Live By", "wiː lˈɪv bI", "b");
  await check("We want to live in peace.", "tu lˈɪv ɪn", "a");
  await check("They live by the river.", "ðA lˈɪv bI", "a");
  await check("a live concert", "ɐ lˈIv kˈɑnsəɹt", "a");
  await check("The broadcast went live on air.", "wˈɛnt lˈIv ˌɔn ˈɛɹ", "a");
  await check("Watch the live stream from Paris.", "lˈIv stɹˈim", "a");
  assert.ok((await phonemize("Metaphors We Live By", "a")).includes("wi lˈɪv bI"));
  assert.ok((await phonemize("a live stream", "a")).includes("lˈIv"));
}

// 9. Quote stripping, punctuation spacing, non-final continuation prosody, and unified G2P parity
{
  const polanyi =
    "Michael Polanyi famously opens “The Tacit Dimension” with the statement that people “know more than we can tell,” meaning that we often rely on embodied and practical understanding for activities or judgments.";
  const r = await check(polanyi, "ˈOpᵊnz ðə tˈæsət dəmˈɛnʃən wɪð ðə stˈAtmənt", "a");
  assert.ok(!/["“”‘’]/.test(r.phonemes), `quote token leaked into phonemes: ${r.phonemes}`);
  assert.ok(r.phonemes.includes("tˈɛl, mˈinɪŋ"), `comma after closing quote lost: ${r.phonemes}`);
  // Exact DOM wordSpans preserved across stripped quotes
  const map = new Map(r.wordSpans.map((w) => [polanyi.slice(w.charStart, w.charEnd), r.phonemes.slice(w.psStart, w.psEnd)]));
  assert.equal(map.get("opens"), "ˈOpᵊnz");
  assert.equal(map.get("Tacit"), "tˈæsət");
  assert.equal(map.get("Dimension"), "dəmˈɛnʃən");
  assert.equal(map.get("tell"), "tˈɛl");
  assert.equal(map.get("meaning"), "mˈinɪŋ");

  // British single quotes (‘...’) preserve internal comma + trailing space and strip quote marks
  const ukQuoted = "He argued that people ‘know more than we can tell,’ meaning intuition matters.";
  const rUk = await check(ukQuoted, "tˈɛl, mˈiːnɪŋ", "b");
  assert.ok(!/['‘’]/.test(rUk.phonemes), rUk.phonemes);

  // Parentheses and en-dashes never glue onto preceding words
  const parens = await check("The results (which were surprising) showed growth.", "ɹəzˈʌlts (wˌɪʧ", "a");
  assert.ok(!/\S\(/.test(parens.phonemes), `glued opening paren: ${parens.phonemes}`);
  const enDash = await check("The test was designed – the results surprised us.", "dəzˈInd — ðə", "a");
  assert.ok(enDash.phonemes.includes(" — "), enDash.phonemes);

  // Non-final split fragments MUST NOT receive a synthetic full-stop period
  const nonFinalComma = await phonemizeWithWords("people “know more than we can tell,”", "a", { isFinal: false });
  assert.ok(nonFinalComma.phonemes.endsWith(","), `expected trailing comma, got: ${nonFinalComma.phonemes}`);
  assert.ok(!nonFinalComma.phonemes.endsWith("."), nonFinalComma.phonemes);
  const nonFinalBare = await phonemizeWithWords("opens “The Tacit Dimension” with the statement", "a", { isFinal: false });
  assert.ok(nonFinalBare.phonemes.endsWith(","), `bare non-final should end in continuing comma, got: ${nonFinalBare.phonemes}`);
  assert.ok(!nonFinalBare.phonemes.endsWith("."), nonFinalBare.phonemes);

  // Unified pipeline parity: phonemize() matches phonemizeWithWords(..., { skipCitations: false, appendTerminal: false })
  const paritySample = "Dr. Xi said “US revenue rose 50% (to $1.2tn)” in the 1990s.";
  const pDirect = await phonemize(paritySample, "a");
  const pWords = (await phonemizeWithWords(paritySample, "a", { skipCitations: false, appendTerminal: false })).phonemes;
  assert.equal(pDirect, pWords);
}

// 10. OOV ALL-CAPS initialisms, possessives/plurals, and hyphenated compounds (US + GB)
{
  // Exact user regression sentences (UK's + EEG)
  const ukSent =
    "while a survey by the UK’s Higher Education Policy Institute found that the use of generative AI to help with assessed work is now almost universal among students.";
  const ukUs = await check(ukSent, "ðə jˌukˈAz hˈIəɹ", "a");
  assert.ok(!ukUs.phonemes.includes("ˈʌks"), `UK’s must not be pronounced as 'ucks': ${ukUs.phonemes}`);
  await check(ukSent, "ðə jˌuːkˈAz hˈIə", "b");

  const eegSent = "They also found weaker EEG connectivity when some participants later wrote without AI";
  const eegUs = await check(eegSent, "wˈikəɹ ˌiˌiʤˈi kənˌɛktˈɪvəɾi", "a");
  assert.ok(!eegUs.phonemes.includes("ˈiɡ"), `EEG must not be pronounced as 'eeg': ${eegUs.phonemes}`);
  await check(eegSent, "wˈiːkə ˌiːˌiːʤˈiː", "b");

  // Possessives, plurals, and hyphenated compounds on OOV initialisms
  await check("UK's economy", "jˌukˈAz", "a");
  await check("UKs and EUs", "jˌukˈAz ænd ˌijˈuz", "a");
  await check("the UN's charter", "ðə jˌuˈɛnz", "a");
  await check("a UK-based firm", "jˌukˈA bˈAst", "a");
  await check("EEG-based scans and EEGs", "ˌiˌiʤˈi bˈAst skˈænz ænd ˌiˌiʤˈiz", "a");
  await check("APIs, CPUs, GPUs, MRIs, URLs, KPIs, and EVs", "ˌApˌiˈIz, sˌipˌijˈuz, ʤˌipˌijˈuz, ˌɛmˌɑɹˈIz, jˌuˌɑɹˈɛlz, kˌApˌiˈIz, ænd ˌivˈiz", "a");
  await check("UX's impact on UI", "jˌuˈɛksᵻz", "a");
  await check("UX's impact on UI", "jˌuːˈɛksɪz", "b");

  // Other OOV 2-3 letter & 4-5 consonant initialisms
  await check("ECG, EKG, ICU, AGI, CLI, NYC, UAE, EPA, UFC, ESG, DEI, SEO, ERP, OTT", "ˌisˌiʤˈi, ˌikˌAʤˈi, ˌIsˌijˈu, ˌAʤˌiˈI, sˌiˌɛlˈI, ˌɛnwˌIsˈi, jˌuˌAˈi, ˌipˌiˈA, jˌuˌɛfsˈi, ˌiˌɛsʤˈi, dˌiˌiˈI, ˌɛsˌiˈO, ˌiˌɑɹpˈi, ˌOtˌitˈi", "a");
  await check("PTSD, ADHD, HTML, HTTPS, GDPR", "pˌitˌiˌɛsdˈi, ˌAdˌiˌAʧdˈi, ˌAʧtˌiˌɛmˈɛl, ˌAʧtˌitˌipˌiˈɛs, ʤˌidˌipˌiˈɑɹ", "a");

  // Mixed-case collision overrides
  await check("open the IDE", "ði ˌIdˌiˈi", "a");
  await check("open the IDE", "ði ˌIdˌiːˈiː", "b");
  await check("the COO spoke", "ðə sˌiˌOˈO", "a");
  await check("ALS research", "ˌAˌɛlˈɛs", "a");
  await check("an MMS message", "ˌɛmˌɛmˈɛs", "a");

  // Negative guards: pronounceable acronyms remain spoken as words
  await check("NASA, NATO, JSON, YAML, OLED, STEM, COVID", "nˈæsə, nˈAɾO, ʤˈAsˈɑn, jˈæmᵊl, ˈOlˌɛd, stˈɛm, kˈOvˌɪd", "a");
}

console.log("phonemize tests passed");
