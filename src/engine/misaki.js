// Misaki G2P (hexgrad/misaki, Apache-2.0) with automatic E2M-mapped eSpeak fallback.
// - Primary lookup: bundled Misaki US/GB gold+silver lexicons (~183k/197k entries, gzip-compressed)
// - Morphological stemming: exact Misaki -s, -ed, -ing voicing rules
// - OOV fallback: conservative Mandarin Pinyin G2P before grouping remaining unknown words/numbers
//   into a single eSpeak-NG call (preserving phrase stress) converted via Misaki's E2M table.

import {
  NON_PINYIN_OVERRIDES_US,
  NON_PINYIN_OVERRIDES_GB,
  isChineseXiContext,
  detectOovPinyin,
  syllablesToEnglishKokoro,
} from "./pinyin.js";

const US_TAUS = new Set("AIOWYiuæɑəɛɪɹʊʌ");
const VOWELS = new Set("AIOQWYaiuæɑɒɔəɛɜɪʊʌᵻ");

// Exact E2M mapping from hexgrad/misaki/misaki/espeak.py (longest keys first).
const E2M_COMMON = [
  ["ʔˌn\u0329", "ʔn"],
  ["ʔn\u0329", "ʔn"],
  ["aɪ", "I"],
  ["aʊ", "W"],
  ["dʒ", "ʤ"],
  ["eɪ", "A"],
  ["tʃ", "ʧ"],
  ["ɔɪ", "Y"],
  ["əl", "ᵊl"],
  ["ʲo", "jo"],
  ["ʲə", "jə"],
  ["ʲ", ""],
  ["ɚ", "əɹ"],
  ["r", "ɹ"],
  ["x", "k"],
  ["ç", "k"],
  ["ɐ", "ə"],
  ["ɬ", "l"],
  ["\u0303", ""],
];

export function espeakToMisaki(ps, british = false) {
  let out = ps.replace(/͡/g, "");
  for (const [oldStr, newStr] of E2M_COMMON) {
    out = out.split(oldStr).join(newStr);
  }
  out = out.replace(/(\S)\u0329/g, "ᵊ$1").replace(/\u0329/g, "");
  if (british) {
    out = out
      .replace(/eə/g, "ɛː")
      .replace(/iə/g, "ɪə")
      .replace(/əʊ/g, "Q");
  } else {
    out = out
      .replace(/oʊ/g, "O")
      .replace(/ɜːɹ/g, "ɜɹ")
      .replace(/ɜː/g, "ɜɹ")
      .replace(/ɪə/g, "iə")
      .replace(/ː/g, "");
  }
  out = out.replace(/o/g, "ɔ").replace(/ɾ/g, "T").replace(/ʔ/g, "t");
  return out;
}

// Curated case-sensitive overrides for known dictionary collisions and high-frequency proper nouns.
const PHRASE_OVERRIDES_US = [
  [/\bXi Jinping['’]s\b/g, "ʃi ʤˈɪnpɪŋz"],
  [/\bXi Jinping\b/g, "ʃi ʤˈɪnpɪŋ"],
  [/\bLos Angeles\b/g, "lˌɑs ˈænʤəlɪs"],
];
const PHRASE_OVERRIDES_GB = [
  [/\bXi Jinping['’]s\b/g, "ʃiː ʤˈɪnpɪŋz"],
  [/\bXi Jinping\b/g, "ʃiː ʤˈɪnpɪŋ"],
  [/\bLos Angeles\b/g, "lˌɒs ˈænʤəlɪs"],
];

const WORD_OVERRIDES_US = {
  ...NON_PINYIN_OVERRIDES_US,
  OpenAI: "ˈOpən ˌAˈI",
  ChatGPT: "ʧˈæt ʤˌi pˌi tˈi",
  Kokoro: "kˈOkəɹO",
  Misaki: "mɪsˈɑki",
  Nguyen: "wˈɪn",
  Huawei: "hwˈɑwˌA",
  IPO: "ˌIpˌiˈO",
  IMF: "ˌIˌɛmˈɛf",
  FAQ: "ˌɛfˌAkjˈu",
  ETA: "ˌitˌiˈA",
  LED: "ˌɛlˌidˈi",
  OS: "ˌOˈɛs",
  ASML: "ˌAˌɛsˌɛmˈɛl",
};
const WORD_OVERRIDES_GB = {
  ...NON_PINYIN_OVERRIDES_GB,
  OpenAI: "ˈQpən ˌAˈI",
  ChatGPT: "ʧˈæt ʤˌiː pˌiː tˈiː",
  Kokoro: "kˈQkəɹQ",
  Misaki: "mɪsˈɑːki",
  Nguyen: "wˈɪn",
  Huawei: "hwˈɑːwˌA",
  IPO: "ˌIpˌiːˈQ",
  IMF: "ˌIˌɛmˈɛf",
  FAQ: "ˌɛfˌAkjˈuː",
  ETA: "ˌiːtˌiːˈA",
  LED: "ˌɛlˌiːdˈiː",
  OS: "ˌQˈɛs",
  ASML: "ˌAˌɛsˌɛmˈɛl",
};

// Initialisms that collide with common lowercase English words; applied only in mixed-case prose
// (skipped in ALL-CAPS headlines/shouting like "JOIN US TODAY" or "HOW IT WORKS").
const MIXED_CASE_OVERRIDES_US = {
  US: "jˌuˈɛs",
  ID: "ˌIdˈi",
  IT: "ˌItˈi",
  LA: "ˌɛlˈA",
  ER: "ˌiˈɑɹ",
  IDE: "ˌIdˌiˈi",
  COO: "sˌiˌOˈO",
  ALS: "ˌAˌɛlˈɛs",
  MMS: "ˌɛmˌɛmˈɛs",
};
const MIXED_CASE_OVERRIDES_GB = {
  US: "jˌuːˈɛs",
  ID: "ˌIdˈiː",
  IT: "ˌItˈiː",
  LA: "ˌɛlˈA",
  ER: "ˌiːˈɑː",
  IDE: "ˌIdˌiːˈiː",
  COO: "sˌiːˌQˈQ",
  ALS: "ˌAˌɛlˈɛs",
  MMS: "ˌɛmˌɛmˈɛs",
};

const LETTER_A_PREV_RE =
  /^(?:grade|series|class|type|plan|option|vitamin|group|tier|level|part|section|appendix|exhibit|model|version|phase|stage|table|figure|column|row|side|team|list|track|block|zone|gate|terminal|line|route|highway|hepatitis|scale|key|note|chord|flat|sharp|major|minor|letter|from|between|and|or)$/i;
const LETTER_A_NEXT_RE = /^(?:and|or|to|through|thru|plus|minus|flat|sharp|major|minor)$/i;

// Contextual disambiguation for the heteronym "live" (verb /lɪv/ vs adjective/adverb /laɪv/).
// Flattened Misaki lexicons store "live" as "lˈIv" (ADJ), so verb uses need contextual override.
const LIVE_ADJ_NEXT_RE =
  /^(?:stream|streams|streaming|music|show|shows|broadcast|broadcasts|concert|concerts|performance|performances|event|events|coverage|video|audio|feed|feeds|tv|television|radio|chat|session|sessions|demo|demos|album|albums|action|wire|wires|ammo|ammunition|round|rounds|fire|audience|audiences|band|bands|blog|update|updates|data|view|report|reports|recording|recordings|match|matches|game|games|sports|score|scores|betting|support|agent|agents|animal|animals|plant|plants|cell|cells|virus|vaccine|culture|cultures|lobster|fish|bait|coral|oak|stock|cattle|load|circuit|current|voltage|grenade|bomb|shell|mine|from)$/i;
const LIVE_ADJ_ON_NEXT2_RE = /^(?:air|stage|tv|television|camera|radio|screen|youtube|twitch|x)$/i;
const LIVE_ADJ_PREV_RE =
  /^(?:go|goes|going|went|gone|is|are|was|were|be|been|being|stay|stays|staying|stayed|remain|remains|broadcast|broadcasting|stream|streaming|streamed|aired|airing|performed|performing|recorded|played|playing|a|an|the|this|that|these|those|my|our|your|his|her|their|its|first|second|new|full|free|real|true|actual|daily|weekly|annual)$/i;
const LIVE_VERB_PREV_RE =
  /^(?:i|we|you|they|who|that|which|to|will|would|shall|should|can|could|may|might|must|do|did|don['’]t|didn['’]t|doesn['’]t|not|never|still|also|now|just|only|actually|really|mostly|mainly|barely|merely|hardly|even|ever|always|often|sometimes|usually|long|let|lets|help|helps|helped|make|makes|made|want|wants|wanted|need|needs|needed|choose|chose|learn|learned|try|trying|tried|plan|planned|hope|hoped|used|ought)$/i;
const LIVE_VERB_NEXT_RE =
  /^(?:in|into|on|upon|at|by|with|without|through|throughout|under|near|beyond|among|within|inside|outside|together|alone|apart|forever|longer|here|there|where|away|off|out|up|down|well|happily|peacefully|comfortably|freely|fully|differently|better|worse|as|like|for|until|till|past)$/i;

function isLiveVerbContext(prevWord, nextWord, nextNextWord = "") {
  if (nextWord && LIVE_ADJ_NEXT_RE.test(nextWord)) return false;
  if (nextWord && nextWord.toLowerCase() === "on" && nextNextWord && LIVE_ADJ_ON_NEXT2_RE.test(nextNextWord)) {
    return false;
  }
  if (prevWord && LIVE_VERB_PREV_RE.test(prevWord)) return true;
  if (prevWord && LIVE_ADJ_PREV_RE.test(prevWord)) return false;
  if (nextWord && LIVE_VERB_NEXT_RE.test(nextWord)) return true;
  return false;
}

/**
 * Post-process a single phoneme segment for Kokoro compatibility.
 * Running this per-entry before stitching keeps wordSpans character offsets exact.
 */
export function postProcessPhonemes(ps, language = "a") {
  let processed = ps
    .replace(/kəkˈoːɹoʊ/g, "kˈOkəɹO")
    .replace(/kəkˈɔːɹəʊ/g, "kˈQkəɹQ")
    .replace(/ʲ/g, "j")
    .replace(/r/g, "ɹ")
    .replace(/x/g, "k")
    .replace(/ɬ/g, "l")
    .replace(/(?<=[a-zɹː])(?=hˈʌndɹɪd)/g, " ")
    .replace(/ z(?=[;:,.!?¡¿—…"«»“” ]|$)/g, "z");
  if (language === "a") processed = processed.replace(/(?<=nˈIn)ti(?!ː)/g, "di");
  return processed;
}

/**
 * Detect ALL-CAPS shouting/headline context (e.g. "JOIN US TODAY", "HOW IT WORKS").
 * Returns true only when no word contains lowercase letters AND at least one 3+ letter
 * ALL-CAPS token is an ordinary lowercase dictionary word (not an acronym like GDP/CPI).
 */
function isAllCapsContext(words, dict) {
  let shoutedRealWords = 0;
  for (const w of words) {
    if (!w) continue;
    if (/[a-z]/.test(w)) return false;
    if (/^[A-Z]{3,}$/.test(w)) {
      if (Object.prototype.hasOwnProperty.call(WORD_OVERRIDES_US, w)) continue;
      if (Object.prototype.hasOwnProperty.call(dict, w.toLowerCase())) shoutedRealWords++;
    }
  }
  return shoutedRealWords >= 1;
}

function isLetterAContext(prevWord, nextWord, hasPunctAfter) {
  if (hasPunctAfter || !nextWord) return true;
  if (/^[A-Z]$/.test(nextWord)) return true;
  if (prevWord && LETTER_A_PREV_RE.test(prevWord)) return true;
  if (LETTER_A_NEXT_RE.test(nextWord)) return true;
  return false;
}

const lexiconCache = new Map();
let customLoader = null;

/**
 * Configure how gzipped Misaki lexicons (`us` | `gb`) are loaded in browser/worker environments.
 * @param {(lang: "us"|"gb") => Promise<Record<string, string>>} fn
 */
export function setLexiconLoader(fn) {
  customLoader = fn;
}

async function defaultLoadLexicon(lang) {
  const url = new URL(`./lexicons/${lang}.json.gz`, import.meta.url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to load lexicon ${lang} (${res.status})`);
  const stream = res.body.pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).json();
}

export async function loadLexicon(language = "a") {
  const key = language === "b" ? "gb" : "us";
  if (lexiconCache.has(key)) return lexiconCache.get(key);
  const promise = (customLoader ? customLoader(key) : defaultLoadLexicon(key)).catch((err) => {
    lexiconCache.delete(key);
    throw err;
  });
  lexiconCache.set(key, promise);
  return promise;
}

function suffixS(stem, british) {
  if (!stem) return null;
  const last = stem[stem.length - 1];
  if ("ptkfθ".includes(last)) return stem + "s";
  if ("szʃʒʧʤ".includes(last)) return stem + (british ? "ɪ" : "ᵻ") + "z";
  return stem + "z";
}

function suffixEd(stem, british) {
  if (!stem) return null;
  const last = stem[stem.length - 1];
  if ("pkfθʃsʧ".includes(last)) return stem + "t";
  if (last === "d") return stem + (british ? "ɪ" : "ᵻ") + "d";
  if (last !== "t") return stem + "d";
  if (british || stem.length < 2) return stem + "ɪd";
  if (US_TAUS.has(stem[stem.length - 2])) return stem.slice(0, -1) + "ɾᵻd";
  return stem + "ᵻd";
}

function suffixIng(stem, british) {
  if (!stem) return null;
  const last = stem[stem.length - 1];
  if (british) {
    if (last === "ə" || last === "ː") return null;
  } else if (stem.length > 1 && last === "t" && US_TAUS.has(stem[stem.length - 2])) {
    return stem.slice(0, -1) + "ɾɪŋ";
  }
  return stem + "ɪŋ";
}

function directLookup(dict, word) {
  if (Object.prototype.hasOwnProperty.call(dict, word)) return dict[word];
  const lower = word.toLowerCase();
  if (lower !== word && Object.prototype.hasOwnProperty.call(dict, lower)) return dict[lower];
  return null;
}

function lookupExact(dict, word, british, allCaps = false) {
  const overrides = british ? WORD_OVERRIDES_GB : WORD_OVERRIDES_US;
  if (Object.prototype.hasOwnProperty.call(overrides, word)) return overrides[word];
  if (!allCaps) {
    const mixed = british ? MIXED_CASE_OVERRIDES_GB : MIXED_CASE_OVERRIDES_US;
    if (Object.prototype.hasOwnProperty.call(mixed, word)) return mixed[word];
  }
  return directLookup(dict, word);
}

function isOovInitialism(word) {
  return /^[A-Z]{2,3}$/.test(word) || /^[B-DF-HJ-NP-TV-XZ]{4,5}$/.test(word);
}

function spellInitialism(word, dict) {
  let out = "";
  for (let i = 0; i < word.length; i++) {
    const letterPs = dict[word[i]];
    if (!letterPs) return null;
    out += i < word.length - 1 ? letterPs.replace(/ˈ/g, "ˌ") : letterPs;
  }
  return out;
}

function lookupPluralInitialism(dict, word, british) {
  // Possessive / plural on an OOV ALL-CAPS initialism:
  // - "UK's", "UK’s", "UK'S" (after normalize_text), "FBI's", "UN's"
  // - "APIs", "CPUs", "GPUs", "MRIs", "EEGs", "UKs" (lowercase -s only, never uppercase -S like "HTTPS"/"GPS")
  if (word.length < 3) return null;
  let base = null;
  if (word.endsWith("'s") || word.endsWith("’s") || word.endsWith("'S") || word.endsWith("’S")) {
    base = word.slice(0, -2);
  } else if (word.endsWith("s")) {
    base = word.slice(0, -1);
  }
  if (base && isOovInitialism(base) && !directLookup(dict, base)) {
    const spelled = spellInitialism(base, dict);
    if (spelled) return suffixS(spelled, british);
  }
  return null;
}

function lookupWord(dict, word, british, allCaps = false) {
  // Check plural/possessive OOV ALL-CAPS initialisms (e.g. APIs, CPUs, UK'S) before lowercasing
  // in directLookup, so lexicon collisions like lowercase "apis"/"cpus" never shadow them.
  const pluralInit = lookupPluralInitialism(dict, word, british);
  if (pluralInit) return pluralInit;

  const exact = lookupExact(dict, word, british, allCaps);
  if (exact) return exact;

  // Possessive / plural -s, -es (only after sibilants/o), -ies
  const lower = word.toLowerCase();
  if (lower.length >= 3 && lower.endsWith("s")) {
    let base = null;
    if (!lower.endsWith("ss")) base = lookupExact(dict, word.slice(0, -1), british, allCaps);
    if (
      !base &&
      (lower.endsWith("'s") || lower.endsWith("’s") || (lower.length > 4 && /(?:[sxz]|[cs]h|o)es$/.test(lower)))
    ) {
      base = lookupExact(dict, word.slice(0, -2), british, allCaps);
    }
    if (!base && lower.length > 4 && lower.endsWith("ies")) {
      base = lookupExact(dict, word.slice(0, -3) + "y", british, allCaps);
    }
    if (base) return suffixS(base, british);
  }

  // OOV ALL-CAPS initialisms (e.g. UK, EEG, ECG, EKG, MRI, ICU, UX, EV, PTSD, HTTPS)
  if (isOovInitialism(word)) {
    const spelled = spellInitialism(word, dict);
    if (spelled) return spelled;
  }

  // Past tense -d, -ed
  if (lower.length >= 4 && lower.endsWith("d")) {
    let base = null;
    if (!lower.endsWith("dd")) base = lookupExact(dict, word.slice(0, -1), british, allCaps);
    if (!base && lower.length > 4 && lower.endsWith("ed") && !lower.endsWith("eed")) {
      base = lookupExact(dict, word.slice(0, -2), british, allCaps);
    }
    if (base) return suffixEd(base, british);
  }

  // -ing
  if (lower.length >= 5 && lower.endsWith("ing")) {
    const base = lower.length > 5 ? lookupExact(dict, word.slice(0, -3), british, allCaps) : null;
    if (base) return suffixIng(base, british);
  }

  // Hyphenated compounds where every part is known
  if (word.includes("-") && word.length > 2) {
    const parts = word.split("-").filter(Boolean);
    if (parts.length > 1) {
      const resolved = parts.map((p) => lookupWord(dict, p, british, allCaps));
      if (resolved.every(Boolean)) return resolved.join(" ");
    }
  }

  return null;
}

function startsWithVowelPhoneme(ps) {
  if (!ps) return false;
  for (let i = 0; i < ps.length; i++) {
    const ch = ps[i];
    if (ch === "ˈ" || ch === "ˌ") continue;
    return VOWELS.has(ch);
  }
  return false;
}

const TOKEN_RE = /[A-Za-z]+(?:['’-][A-Za-z]+)*|\d+(?:[.,]\d+)*|\S+/g;

/**
 * Phonemize a single punctuation-free clause using Misaki lexicons + grouped eSpeak fallback.
 * @param {string} clause
 * @param {"a"|"b"} language
 * @param {(text: string, lang: string) => Promise<string>} espeakFallback
 */
export async function phonemizeClause(clause, language, espeakFallback) {
  const british = language === "b";
  const espeakLang = british ? "en" : "en-us";
  const dict = await loadLexicon(language);

  // Replace curated multi-word proper-noun phrases with unique sentinel tokens
  const phraseOverrides = british ? PHRASE_OVERRIDES_GB : PHRASE_OVERRIDES_US;
  const sentinels = new Map();
  let text = clause;
  let sIdx = 0;
  for (const [re, ps] of phraseOverrides) {
    text = text.replace(re, () => {
      const key = `__OV${sIdx++}__`;
      sentinels.set(key, ps);
      return key;
    });
  }

  const rawTokens = text.match(TOKEN_RE);
  if (!rawTokens || rawTokens.length === 0) return "";
  const allCaps = isAllCapsContext(rawTokens, dict);

  // First pass: resolve every token that hits Misaki, contextual Xi, or OOV Pinyin; mark remaining OOV as null
  const items = rawTokens.map((tok, idx) => {
    if (sentinels.has(tok)) return { tok, ps: sentinels.get(tok), isThe: false };
    if (tok === "a") return { tok, ps: "ɐ", isThe: false };
    const prevTok = idx > 0 ? rawTokens[idx - 1] : "";
    const nextTok = idx + 1 < rawTokens.length ? rawTokens[idx + 1] : "";
    if (tok === "A") {
      return { tok, ps: isLetterAContext(prevTok, nextTok, !nextTok) ? "ˈA" : "ɐ", isThe: false };
    }
    if (tok.toLowerCase() === "the") return { tok, ps: null, isThe: true };
    if (tok.toLowerCase() === "live") {
      const nextNextTok = idx + 2 < rawTokens.length ? rawTokens[idx + 2] : "";
      if (isLiveVerbContext(prevTok, nextTok, nextNextTok)) return { tok, ps: "lˈɪv", isThe: false };
    }
    if (isChineseXiContext(tok, prevTok, nextTok, clause)) {
      const base = british ? "ʃiː" : "ʃi";
      return { tok, ps: /['’]s$/.test(tok) ? suffixS(base, british) : base, isThe: false };
    }
    if (/^[A-Za-z]/.test(tok) && !/\d/.test(tok)) {
      const ps = lookupWord(dict, tok, british, allCaps);
      if (ps) return { tok, ps, isThe: false };
      const pinyinHit = detectOovPinyin(tok, prevTok, nextTok, (w) => directLookup(dict, w) !== null);
      if (pinyinHit) {
        let pps = syllablesToEnglishKokoro(pinyinHit.syllables, british);
        if (pinyinHit.possessive) pps = suffixS(pps, british);
        return { tok, ps: pps, isThe: false };
      }
    }
    return { tok, ps: null, isThe: false };
  });

  // Second pass: batch consecutive OOV tokens into a single eSpeak call (preserves phrase stress)
  const fallbackRuns = [];
  let i = 0;
  while (i < items.length) {
    if (items[i].ps === null && !items[i].isThe) {
      const start = i;
      while (i < items.length && items[i].ps === null && !items[i].isThe) i++;
      fallbackRuns.push({ start, end: i, text: items.slice(start, i).map((x) => x.tok).join(" ") });
    } else {
      i++;
    }
  }

  if (fallbackRuns.length > 0) {
    const resolved = await Promise.all(
      fallbackRuns.map(async (run) => {
        const raw = await espeakFallback(run.text, espeakLang);
        return espeakToMisaki(raw, british);
      }),
    );
    for (let r = 0; r < fallbackRuns.length; r++) {
      const run = fallbackRuns[r];
      items[run.start].ps = resolved[r];
      for (let k = run.start + 1; k < run.end; k++) items[k].ps = "";
    }
  }

  // Third pass: resolve "the" using the following token's phoneme (ðə vs ði)
  for (let idx = 0; idx < items.length; idx++) {
    if (!items[idx].isThe) continue;
    let nextPs = "";
    for (let j = idx + 1; j < items.length; j++) {
      if (items[j].ps) {
        nextPs = items[j].ps;
        break;
      }
    }
    items[idx].ps = startsWithVowelPhoneme(nextPs) ? "ði" : "ðə";
  }

  return items.map((x) => x.ps).filter(Boolean).join(" ");
}

/**
 * Phonemize an array of word/punctuation entries while returning exact phoneme character spans
 * for every spoken word (enabling word-by-word timestamp alignment with Kokoro's pred_dur).
 * @param {{kind:"word"|"punct", text:string, spoken?:string, charStart:number, charEnd:number}[]} entries
 * @param {"a"|"b"} language
 * @param {(text: string, lang: string) => Promise<string>} espeakFallback
 */
export async function phonemizeEntries(entries, language, espeakFallback) {
  const british = language === "b";
  const espeakLang = british ? "en" : "en-us";
  const dict = await loadLexicon(language);

  const pairOverrides = british
    ? { "Xi Jinping": ["ʃiː", "ʤˈɪnpɪŋ"], "Los Angeles": ["lˌɒs", "ˈænʤəlɪs"] }
    : { "Xi Jinping": ["ʃi", "ʤˈɪnpɪŋ"], "Los Angeles": ["lˌɑs", "ˈænʤəlɪs"] };

  // Detect ALL-CAPS context from original word tokens before normalization
  const allCaps = isAllCapsContext(
    entries.filter((e) => e.kind === "word").map((e) => e.text),
    dict,
  );
  const fullText = entries
    .filter((e) => e.kind === "word")
    .map((e) => (e.spoken ?? e.text).trim())
    .join(" ");

  // Resolve each entry: direct dictionary hit, pair override, contextual Xi, OOV Pinyin, "the", or OOV (ps = null)
  const items = entries.map((e) => ({ ...e, ps: null, isThe: false }));

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.kind === "punct") {
      it.ps = it.text;
      continue;
    }
    const spoken = (it.spoken ?? it.text).trim();
    if (!spoken) {
      it.ps = "";
      continue;
    }
    // Check 2-word phrase overrides (e.g. "Xi Jinping", "Xi Jinping's", "Los Angeles")
    if (i + 1 < items.length && items[i + 1].kind === "word") {
      const nextSpoken = (items[i + 1].spoken ?? items[i + 1].text).trim();
      const nextHasPoss = /['’]s$/.test(nextSpoken);
      const nextBase = nextHasPoss ? nextSpoken.slice(0, -2) : nextSpoken;
      const pairKey = `${spoken} ${nextBase}`;
      if (pairOverrides[pairKey]) {
        it.ps = pairOverrides[pairKey][0];
        items[i + 1].ps = nextHasPoss
          ? suffixS(pairOverrides[pairKey][1], british)
          : pairOverrides[pairKey][1];
        i++;
        continue;
      }
    }
    if (spoken === "a") {
      it.ps = "ɐ";
      continue;
    }
    if (spoken === "A") {
      let prevWord = "";
      for (let j = i - 1; j >= 0; j--) {
        if (items[j].kind === "punct") break;
        if (items[j].kind === "word") {
          prevWord = items[j].text;
          break;
        }
      }
      const nextItem = i + 1 < items.length ? items[i + 1] : null;
      const hasPunctAfter = !nextItem || nextItem.kind === "punct";
      const nextWord = nextItem && nextItem.kind === "word" ? nextItem.text : "";
      it.ps = isLetterAContext(prevWord, nextWord, hasPunctAfter) ? "ˈA" : "ɐ";
      continue;
    }
    if (spoken.toLowerCase() === "the") {
      it.isThe = true;
      continue;
    }
    const prevWord =
      i > 0 && items[i - 1].kind === "word" ? (items[i - 1].spoken ?? items[i - 1].text).trim() : "";
    const nextWord =
      i + 1 < items.length && items[i + 1].kind === "word"
        ? (items[i + 1].spoken ?? items[i + 1].text).trim()
        : "";
    if (spoken.toLowerCase() === "live") {
      const nextNextWord =
        i + 2 < items.length && items[i + 1].kind === "word" && items[i + 2].kind === "word"
          ? (items[i + 2].spoken ?? items[i + 2].text).trim()
          : "";
      if (isLiveVerbContext(prevWord, nextWord, nextNextWord)) {
        it.ps = "lˈɪv";
        continue;
      }
    }
    if (isChineseXiContext(spoken, prevWord, nextWord, fullText)) {
      const base = british ? "ʃiː" : "ʃi";
      it.ps = /['’]s$/.test(spoken) ? suffixS(base, british) : base;
      continue;
    }
    // Single clean word: look up directly in Misaki, then conservative OOV Pinyin fallback
    if (/^[A-Za-z]+(?:['’-][A-Za-z]+)*$/.test(spoken)) {
      const hit = lookupWord(dict, spoken, british, allCaps);
      if (hit) {
        it.ps = hit;
        continue;
      }
      const pinyinHit = detectOovPinyin(spoken, prevWord, nextWord, (w) => directLookup(dict, w) !== null);
      if (pinyinHit) {
        let pps = syllablesToEnglishKokoro(pinyinHit.syllables, british);
        if (pinyinHit.possessive) pps = suffixS(pps, british);
        it.ps = pps;
        continue;
      }
    }
    // Multi-word normalized token (e.g., "$42.50" -> "42 dollars and 50 cents", "Jan. 15" -> "January")
    if (/\s/.test(spoken)) {
      it.ps = await phonemizeClause(spoken, language, espeakFallback);
      continue;
    }
    // Single OOV word / number -> handled in grouped eSpeak pass below
  }

  // Group adjacent OOV words (not crossing punctuation) into one eSpeak call to preserve phrase stress
  const runs = [];
  let i = 0;
  while (i < items.length) {
    if (items[i].kind === "word" && items[i].ps === null && !items[i].isThe) {
      const start = i;
      while (i < items.length && items[i].kind === "word" && items[i].ps === null && !items[i].isThe) i++;
      runs.push({ start, end: i, text: items.slice(start, i).map((x) => (x.spoken ?? x.text).trim()).join(" ") });
    } else {
      i++;
    }
  }

  if (runs.length > 0) {
    const resolved = await Promise.all(
      runs.map(async (run) => {
        const raw = await espeakFallback(run.text, espeakLang);
        return espeakToMisaki(raw, british).trim();
      }),
    );
    for (let r = 0; r < runs.length; r++) {
      const run = runs[r];
      const count = run.end - run.start;
      const out = resolved[r];
      if (count === 1) {
        items[run.start].ps = out;
      } else {
        const parts = out.split(/\s+/).filter(Boolean);
        if (parts.length === count) {
          for (let k = 0; k < count; k++) items[run.start + k].ps = parts[k];
        } else {
          // Proportional fallback if eSpeak merged/split words
          for (let k = 0; k < count; k++) {
            const p0 = Math.floor((k * parts.length) / count);
            const p1 = Math.max(p0 + 1, Math.floor(((k + 1) * parts.length) / count));
            items[run.start + k].ps = parts.slice(p0, p1).join(" ");
          }
        }
      }
    }
  }

  // Resolve "the" using next word's phoneme
  for (let idx = 0; idx < items.length; idx++) {
    if (!items[idx].isThe) continue;
    let nextPs = "";
    for (let j = idx + 1; j < items.length; j++) {
      if (items[j].kind === "word" && items[j].ps) {
        nextPs = items[j].ps;
        break;
      }
    }
    items[idx].ps = startsWithVowelPhoneme(nextPs) ? "ði" : "ðə";
  }

  // Stitch phonemes while recording exact [psStart, psEnd] per original word.
  // Post-process each word segment BEFORE recording offsets so length-changing rules
  // (e.g. inserting a space before "hˈʌndɹɪd") never shift subsequent wordSpans.
  let phonemes = "";
  const wordSpans = [];
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    if (it.kind === "punct") {
      if (!it.text || !it.text.trim()) continue;
      let p = it.text;
      if (p.startsWith(" ") && (phonemes.length === 0 || /\s$/.test(phonemes))) p = p.slice(1);
      phonemes += p;
    } else {
      const seg = postProcessPhonemes((it.ps || "").trim(), language).trim();
      if (!seg) continue;
      if (phonemes.length > 0 && !/[\s(“"«]$/.test(phonemes)) phonemes += " ";
      const psStart = phonemes.length;
      phonemes += seg;
      const psEnd = phonemes.length;
      wordSpans.push({ charStart: it.charStart, charEnd: it.charEnd, psStart, psEnd });
    }
  }

  return { phonemes: phonemes.trimEnd(), wordSpans };
}
