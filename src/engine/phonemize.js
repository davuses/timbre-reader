// Text normalisation + phonemisation for Kokoro.
// Uses official Misaki US/GB lexicons (hexgrad/misaki, Apache-2.0) with automatic E2M-mapped
// eSpeak-NG ("phonemizer") fallback for out-of-vocabulary words, proper nouns, and numbers.
import { phonemize as espeakng } from "phonemizer";
import {
  phonemizeEntries,
  espeakToMisaki,
  postProcessPhonemes,
  loadLexicon,
  setLexiconLoader,
} from "./misaki.js";
import { cleanSpeechSpans } from "../shared/chunker.js";
export { loadLexicon, setLexiconLoader };

const DECADE_WORDS = {
  "00": "hundreds",
  "10": "tens",
  "20": "twenties",
  "30": "thirties",
  "40": "forties",
  "50": "fifties",
  "60": "sixties",
  "70": "seventies",
  "80": "eighties",
  "90": "nineties",
};

const CURRENCY_PREFIX_NAMES = {
  US: "US",
  CA: "Canadian",
  AU: "Australian",
  HK: "Hong Kong",
  SG: "Singapore",
  NZ: "New Zealand",
};

const CURRENCY_UNITS = {
  $: { singular: "dollar", plural: "dollars", coinS: "cent", coinP: "cents" },
  "£": { singular: "pound", plural: "pounds", coinS: "penny", coinP: "pence" },
  "€": { singular: "euro", plural: "euros", coinS: "cent", coinP: "cents" },
  "¥": { singular: "yen", plural: "yen", coinS: null, coinP: null },
};

const MAG_SUFFIX_WORDS = {
  k: "thousand",
  m: "million",
  mn: "million",
  b: "billion",
  bn: "billion",
  t: "trillion",
  tn: "trillion",
};

const MAG_WORD_RE = /^(?:hundred|thousand|million|billion|trillion)$/i;

const CURRENCY_TOKEN_RE = /^(?:(US|CA|AU|HK|SG|NZ)\$|([$£€¥]))(\d[\d,]*(?:\.\d+)?)(tn|bn|mn|[kmbt])?$/i;

const ROMAN_CARDINAL = {
  II: "two",
  III: "three",
  IV: "four",
  VI: "six",
  VII: "seven",
  VIII: "eight",
  IX: "nine",
  XI: "eleven",
  XII: "twelve",
  XIII: "thirteen",
  XIV: "fourteen",
  XV: "fifteen",
  XVI: "sixteen",
  XVII: "seventeen",
  XVIII: "eighteen",
  XIX: "nineteen",
  XX: "twenty",
};

const ROMAN_ORDINAL = {
  II: "the second",
  III: "the third",
  IV: "the fourth",
  VI: "the sixth",
  VII: "the seventh",
  VIII: "the eighth",
  IX: "the ninth",
  XI: "the eleventh",
  XII: "the twelfth",
  XIII: "the thirteenth",
  XIV: "the fourteenth",
  XV: "the fifteenth",
  XVI: "the sixteenth",
  XVII: "the seventeenth",
  XVIII: "the eighteenth",
  XIX: "the nineteenth",
  XX: "the twentieth",
};

const MONARCH_RE =
  /^(?:King|Queen|Pope|Emperor|Empress|Tsar|Czar|Prince|Princess|Henry|Edward|George|Charles|James|William|Richard|Elizabeth|Victoria|Louis|Philip|Ferdinand|Alfonso|Frederick|Alexander|Nicholas|Peter|Catherine|Ivan|John|Paul|Benedict|Leo|Pius|Gregory|Innocent|Urban|Clement|Francis|Stephen)$/;

const IV_MEDICAL_PREV_RE = /^(?:an|on|the|my|his|her|their|your)$/i;
const IV_MEDICAL_NEXT_RE = /^(?:drip|drips|fluid|fluids|line|lines|bag|bags|needle|therapy|catheter|infusion|antibiotics|hydration|sedation)$/i;

function formatNumberSpoken(numRaw) {
  const clean = numRaw.replace(/,/g, "");
  if (!clean.includes(".")) return clean;
  const [a, b] = clean.split(".");
  return `${a} point ${b.split("").join(" ")}`;
}

function parseCurrencyToken(raw) {
  const m = raw.match(CURRENCY_TOKEN_RE);
  if (!m) return null;
  const [, region, sym, numRaw, mag] = m;
  const unit = CURRENCY_UNITS[sym || "$"];
  if (!unit) return null;
  const prefixWords = region ? CURRENCY_PREFIX_NAMES[region.toUpperCase()] || region.toUpperCase() : "";
  const magWord = mag ? MAG_SUFFIX_WORDS[mag.toLowerCase()] : "";
  return { ...unit, prefixWords, numRaw, magWord };
}

function expandCurrency(parsed, hasFollowingMagWord = false) {
  const prefix = parsed.prefixWords ? `${parsed.prefixWords} ` : "";
  if (parsed.magWord) {
    return {
      spoken: `${formatNumberSpoken(parsed.numRaw)} ${parsed.magWord} ${prefix}${parsed.plural}`,
      appendUnit: null,
    };
  }
  if (hasFollowingMagWord) {
    return {
      spoken: formatNumberSpoken(parsed.numRaw),
      appendUnit: `${prefix}${parsed.plural}`,
    };
  }
  const clean = parsed.numRaw.replace(/,/g, "");
  if (!clean.includes(".")) {
    const unit = clean === "1" ? parsed.singular : parsed.plural;
    return { spoken: `${clean} ${prefix}${unit}`, appendUnit: null };
  }
  const [b, c] = clean.split(".");
  if (parsed.coinS && c.length <= 2) {
    const d = parseInt(c.padEnd(2, "0"), 10);
    const bill = b === "1" ? parsed.singular : parsed.plural;
    if (d === 0) return { spoken: `${b} ${prefix}${bill}`, appendUnit: null };
    const coin = d === 1 ? parsed.coinS : parsed.coinP;
    return { spoken: `${b} ${prefix}${bill} and ${d} ${coin}`, appendUnit: null };
  }
  return { spoken: `${formatNumberSpoken(clean)} ${prefix}${parsed.plural}`, appendUnit: null };
}

function expandAmpersand(raw) {
  if (raw === "&") return "and";
  const parts = raw.split("&").map((p) => (/^[A-Z]{1,2}$/.test(p) ? p.split("").join(" ") : p));
  return parts.join(" and ");
}

function expandPercent(raw) {
  return `${formatNumberSpoken(raw.slice(0, -1))} percent`;
}

function expandTemperature(raw) {
  const m = raw.match(/^(-)?(\d+(?:\.\d+)?)°([CFcf])?$/);
  if (!m) return raw;
  const [, neg, num, unit] = m;
  const sign = neg ? "minus " : "";
  const numSpoken = formatNumberSpoken(num);
  if (!unit) return `${sign}${numSpoken} degrees`;
  const scale = unit.toUpperCase() === "C" ? "Celsius" : "Fahrenheit";
  return `${sign}${numSpoken} degrees ${scale}`;
}

function expandRoman(raw, prevWord, nextWord) {
  if (!Object.prototype.hasOwnProperty.call(ROMAN_CARDINAL, raw)) return null;
  if (raw === "IV") {
    if ((prevWord && IV_MEDICAL_PREV_RE.test(prevWord)) || (nextWord && IV_MEDICAL_NEXT_RE.test(nextWord))) {
      return "I V";
    }
  }
  if (prevWord && MONARCH_RE.test(prevWord)) return ROMAN_ORDINAL[raw];
  return ROMAN_CARDINAL[raw];
}

function split(text, regex) {
  const result = [];
  let prev = 0;
  for (const match of text.matchAll(regex)) {
    const fullMatch = match[0];
    if (prev < match.index) result.push({ match: false, text: text.slice(prev, match.index) });
    if (fullMatch.length > 0) result.push({ match: true, text: fullMatch });
    prev = match.index + fullMatch.length;
  }
  if (prev < text.length) result.push({ match: false, text: text.slice(prev) });
  return result;
}

function split_num(match) {
  if (match.includes(".")) return match;
  if (match.includes(":")) {
    const [h, m] = match.split(":").map(Number);
    if (m === 0) return `${h} o'clock`;
    if (m < 10) return `${h} oh ${m}`;
    return `${h} ${m}`;
  }
  const decadeMatch = match.match(/^(1[1-9]|20)([0-9]0)s$/);
  if (decadeMatch) {
    const [, century, decade] = decadeMatch;
    if (match === "2000s") return match;
    return `${century} ${DECADE_WORDS[decade]}`;
  }
  const year = parseInt(match.slice(0, 4), 10);
  if (year < 1100 || year % 1000 < 10) return match;
  const left = match.slice(0, 2);
  const right = parseInt(match.slice(2, 4), 10);
  const suffix = match.endsWith("s") ? "s" : "";
  if (year % 1000 >= 100 && year % 1000 <= 999) {
    if (right === 0) return `${left} hundred${suffix}`;
    if (right < 10) return `${left} oh ${right}${suffix}`;
  }
  return `${left} ${right}${suffix}`;
}

function point_num(match) {
  const [a, b] = match.split(".");
  return `${a} point ${b.split("").join(" ")}`;
}

const MONTH_ABBR = {
  Jan: "January",
  Feb: "February",
  Mar: "March",
  Apr: "April",
  Aug: "August",
  Sep: "September",
  Sept: "September",
  Oct: "October",
  Nov: "November",
  Dec: "December",
};

const FULL_CURRENCY_RE =
  /(?:(?:US|CA|AU|HK|SG|NZ)\$|[£€¥$])\d[\d,]*(?:\.\d+)?(?:(?:tn|bn|mn|[kmbtKMBT])\b)?(?:\s+(?:hundred|thousand|million|billion|trillion)\b)?/gi;

export function normalize_text(text) {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/«/g, "“")
    .replace(/»/g, "”")
    .replace(/[“”]/g, '"')
    .replace(/\(/g, "«")
    .replace(/\)/g, "»")
    .replace(/、/g, ", ")
    .replace(/。/g, ". ")
    .replace(/！/g, "! ")
    .replace(/，/g, ", ")
    .replace(/：/g, ": ")
    .replace(/；/g, "; ")
    .replace(/？/g, "? ")
    .replace(/[^\S \n]/g, " ")
    .replace(/  +/g, " ")
    .replace(/(?<=\n) +(?=\n)/g, "")
    .replace(FULL_CURRENCY_RE, (m) => {
      const magMatch = m.match(/^(.*?)\s+(hundred|thousand|million|billion|trillion)$/i);
      const token = magMatch ? magMatch[1] : m;
      const parsed = parseCurrencyToken(token);
      if (!parsed) return m;
      if (magMatch && !parsed.magWord) {
        const { spoken, appendUnit } = expandCurrency(parsed, true);
        return `${spoken} ${magMatch[2]} ${appendUnit}`;
      }
      return expandCurrency(parsed, false).spoken;
    })
    .replace(/\d[\d,]*(?:\.\d+)?%/g, expandPercent)
    .replace(/(?<!\d)-?\d+(?:\.\d+)?°(?:[CFcf]\b)?/g, expandTemperature)
    .replace(/\b[Cc]\+\+/g, "C plus plus")
    .replace(/\b([A-Za-z])#/g, "$1 sharp")
    .replace(/(?<![A-Za-z0-9])\.NET\b/g, "dot net")
    .replace(/\b[A-Za-z]+&[A-Za-z]+\b/g, expandAmpersand)
    .replace(/(?<=\s)&(?=\s)/g, "and")
    .replace(/\bD[Rr]\.(?= [A-Z])/g, "Doctor")
    .replace(/\bProf\.(?= [A-Z])/g, "Professor")
    .replace(/\b(?:Mr\.|MR\.(?= [A-Z]))/g, "Mister")
    .replace(/\b(?:Ms\.|MS\.(?= [A-Z]))/g, "Miss")
    .replace(/\b(?:Mrs\.|MRS\.(?= [A-Z]))/g, "Mrs")
    .replace(/\bJr\./g, "Junior")
    .replace(/\bSr\./g, "Senior")
    .replace(/\b[Vv]s\.(?=\s|$)/g, "versus")
    .replace(/\bNo\.(?=\s+\d)/g, "number")
    .replace(/\bSt\.(?=\s+[A-Z])/g, "Saint")
    .replace(/(?<=[A-Z][A-Za-z0-9]*\s)St\.(?!\s+[A-Z])/g, "Street")
    .replace(/\b(?:e\.g\.|E\.g\.)/g, "E G")
    .replace(/\b(?:i\.e\.|I\.e\.)/g, "I E")
    .replace(/\bU\.S\.A\./g, "U S A")
    .replace(/\bU\.S\./g, "U S")
    .replace(/\bU\.K\./g, "U K")
    .replace(/\bPh\.D\./g, "P H D")
    .replace(/\b[Aa]\.m\./g, "A M")
    .replace(/\b[Pp]\.m\./g, "P M")
    .replace(/\b(Jan|Feb|Mar|Apr|Aug|Sept?|Oct|Nov|Dec)\.(?=\s+\d{1,2}\b)/g, (_, m) => MONTH_ABBR[m] || m)
    .replace(/\betc\.(?! [A-Z])/gi, "etc")
    .replace(/(?<![A-Za-z0-9])'([2-9]0)s\b/g, (_, d) => DECADE_WORDS[d] || _)
    .replace(/\b(y)eah?\b/gi, "$1e'a")
    .replace(/\d*\.\d+|\b\d{4}s?\b|(?<!:)\b(?:[1-9]|1[0-2]):[0-5]\d\b(?!:)/g, split_num)
    .replace(/(?<=\d),(?=\d)/g, "")
    .replace(/(?<![A-Za-z0-9])\.(\d+)/g, (_, d) => `point ${d.split("").join(" ")}`)
    .replace(/\d+\.\d+/g, point_num)
    .replace(/(?<=\d)-(?=\d)/g, " to ")
    .replace(/(?<=\d)S/g, " S")
    .replace(/(?<=[BCDFGHJ-NP-TV-Z])'?s\b/g, "'S")
    .replace(/(?<=X')S\b/g, "s")
    .replace(/(?:[A-Za-z]\.){2,} [a-z]/g, (m) => m.replace(/\./g, "-"))
    .replace(/(?<=[A-Z])\.(?=[A-Z])/gi, "-")
    .trim();
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const PUNCTUATION = ';:,.!?¡¿—…"«»“”(){}[]';
const PUNCTUATION_PATTERN = new RegExp(`(\\s*[${escapeRegExp(PUNCTUATION)}]+\\s*)+`, "g");

async function espeakRaw(text, lang) {
  return (await espeakng(text, lang)).join(" ");
}

/**
 * @param {string} text
 * @param {"a"|"b"} language "a" = American English, "b" = British English
 */
export async function phonemize(text, language = "a") {
  const { phonemes } = await phonemizeWithWords(text, language, { skipCitations: false, appendTerminal: false });
  return phonemes;
}

async function phonemizeEspeakFallback(text, language = "a") {
  const normalized = normalize_text(text).replace(/["“”«»]/g, "");
  const sections = split(normalized, PUNCTUATION_PATTERN);
  const british = language === "b";
  const lang = british ? "en" : "en-us";
  const ps = (
    await Promise.all(
      sections.map(async ({ match, text: seg }) => {
        if (match) return seg;
        return espeakToMisaki(await espeakRaw(seg, lang), british);
      }),
    )
  ).join("");
  return postProcessPhonemes(ps, language).trim();
}

const RAW_SCAN_RE = new RegExp(
  [
    // Currencies with optional region prefix and magnitude suffix ($1.2tn, US$500m, €500m, ¥100bn)
    String.raw`(?:(?:US|CA|AU|HK|SG|NZ)\$|[£€¥$])\d[\d,]*(?:\.\d+)?(?:(?:tn|bn|mn|[kmbtKMBT])\b)?`,
    // Percentages (50%, 3.5%)
    String.raw`\d[\d,]*(?:\.\d+)?%`,
    // Temperatures (-5°C, 30°C, 72°F, 90°)
    String.raw`(?<!\d)-?\d+(?:\.\d+)?°(?:[CFcf]\b)?`,
    // Programming / tech symbol tokens (C++, C#, F#, .NET)
    String.raw`\b[Cc]\+\+|\b[A-Za-z]#|(?<![A-Za-z0-9])\.NET\b`,
    // Ampersand compounds & standalone & (M&A, AT&T, S&P, &)
    String.raw`[A-Za-z]+&[A-Za-z]+|&`,
    // Multi-period abbreviations (e.g., i.e., U.S., U.S.A., U.K., Ph.D., a.m., p.m., etc.)
    String.raw`\b(?:[Ee]\.g|[Ii]\.e|[Ee]tc|U\.S(?:\.A)?|U\.K|Ph\.D|[Aa]\.m|[Pp]\.m)\.`,
    // "No." only when followed by a digit (avoids swallowing sentence-final "No.")
    String.raw`\bNo\.(?=\s+\d)`,
    // Titles, corporate, and month abbreviations
    String.raw`\b(?:D[Rr]|M(?:rs?|s)|MR|MRS|MS|Prof|St|[Vv]s|Jr|Sr|Inc|Corp|Ltd|Jan|Feb|Mar|Apr|Aug|Sept?|Oct|Nov|Dec)\.`,
    // Apostrophe decades ('80s, '90s)
    String.raw`(?<![A-Za-z0-9])['’][2-9]0s\b`,
    // Leading decimals (.5, .25)
    String.raw`(?<![A-Za-z0-9])\.\d+`,
    // Standard words, numbers, contractions, hyphenated/dotted tokens
    String.raw`[A-Za-z0-9]+(?:['’.:-][A-Za-z0-9]+)*`,
    // Punctuation runs (including en-dash and standalone curly single quotes)
    String.raw`[;:,.!?¡¿—–…"«»“”‘’(){}\[\]]+`,
  ].join("|"),
  "g",
);

/**
 * Normalize a punctuation run for Kokoro prosody:
 * - Strip quotation marks and non-vocab brackets (which trigger unnatural 330-390ms dialogue pauses
 *   around inline book titles, scare quotes, and embedded phrases in web prose)
 * - Convert spaced en-dashes to em-dashes (in Kokoro's vocab)
 * - Preserve leading space before opening brackets and spaced dashes so punctuation is never glued to words
 */
function normalizePunctToken(rawTok, hasSpaceBefore, hasSpaceAfter) {
  // Strip quotation marks and curly/square brackets not in Kokoro's vocabulary
  let cleaned = rawTok.replace(/["“”‘’«»{}\[\]]/g, "");
  // Convert standalone en-dash to em-dash (Kokoro has "—" in VOCAB, not "–")
  if (hasSpaceBefore || hasSpaceAfter) cleaned = cleaned.replace(/–/g, "—");
  else cleaned = cleaned.replace(/–/g, "");
  // Collapse duplicate punctuation runs left after stripping
  cleaned = cleaned.replace(/([,;:])\1+/g, "$1");
  if (!cleaned) return "";

  const leadSpace = hasSpaceBefore && /^[(\u2014]/.test(cleaned) ? " " : "";
  const trailSpace = hasSpaceAfter && !/^\($/.test(cleaned) ? " " : "";
  return leadSpace + cleaned + trailSpace;
}

/**
 * Phonemize raw chunk text while returning character-exact word spans in the original chunk string.
 * Applies citation/URL skipping cleanly without shifting DOM character offsets.
 * @param {string} text
 * @param {"a"|"b"} language
 * @param {{skipCitations?: boolean, isFinal?: boolean, appendTerminal?: boolean}} [opts]
 * @returns {Promise<{phonemes: string, wordSpans: {charStart:number, charEnd:number, psStart:number, psEnd:number}[]}>}
 */
export async function phonemizeWithWords(
  text,
  language = "a",
  { skipCitations = true, isFinal = true, appendTerminal = true } = {},
) {
  const edits = cleanSpeechSpans(text, { skipCitations });
  const entries = [];

  const scanSlice = (from, to) => {
    const sub = text.slice(from, to);
    RAW_SCAN_RE.lastIndex = 0;
    let m;
    while ((m = RAW_SCAN_RE.exec(sub)) !== null) {
      const tok = m[0];
      const charStart = from + m.index;
      const charEnd = charStart + tok.length;
      if (/^[;:,.!?¡¿—–…"«»“”‘’(){}\[\]]+$/.test(tok)) {
        const hasSpaceBefore = charStart > from && /\s/.test(text[charStart - 1]);
        const hasSpaceAfter = charEnd < to && /\s/.test(text[charEnd]);
        const normPunct = normalizePunctToken(tok, hasSpaceBefore, hasSpaceAfter);
        if (normPunct) {
          entries.push({ kind: "punct", text: normPunct, charStart, charEnd });
        }
      } else {
        entries.push({ kind: "word", text: tok, charStart, charEnd });
      }
    }
  };

  let cursor = 0;
  for (const e of edits) {
    if (e.start > cursor) scanSlice(cursor, e.start);
    if (e.replace) {
      entries.push({ kind: "word", text: text.slice(e.start, e.end), spoken: e.replace, charStart: e.start, charEnd: e.end });
    }
    cursor = e.end;
  }
  if (cursor < text.length) scanSlice(cursor, text.length);

  // Normalize each word's spoken text cleanly (using adjacent word context without crossing punctuation)
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.kind !== "word") continue;
    const raw = e.spoken ?? e.text;
    const prevAdj = i > 0 && entries[i - 1].kind === "word" ? entries[i - 1].text : "";
    const nextAdj = i + 1 < entries.length && entries[i + 1].kind === "word" ? entries[i + 1].text : "";
    let norm = raw;

    const currency = parseCurrencyToken(raw);
    if (currency) {
      const hasNextMag = !currency.magWord && MAG_WORD_RE.test(nextAdj);
      const { spoken, appendUnit } = expandCurrency(currency, hasNextMag);
      norm = spoken;
      if (appendUnit) entries[i + 1]._appendCurrencyUnit = appendUnit;
    } else if (/^\d[\d,]*(?:\.\d+)?%$/.test(raw)) {
      norm = expandPercent(raw);
    } else if (/^-?\d+(?:\.\d+)?°(?:[CFcf])?$/.test(raw)) {
      norm = expandTemperature(raw);
    } else if (/^[Cc]\+\+$/.test(raw)) {
      norm = "C plus plus";
    } else if (/^([A-Za-z])#$/.test(raw)) {
      norm = `${raw[0]} sharp`;
    } else if (raw === ".NET") {
      norm = "dot net";
    } else if (raw === "&" || /^[A-Za-z]+&[A-Za-z]+$/.test(raw)) {
      norm = expandAmpersand(raw);
    } else if (/^\.\d+$/.test(raw)) {
      norm = `point ${raw.slice(1).split("").join(" ")}`;
    } else if (/^['’]([2-9]0)s$/.test(raw)) {
      norm = DECADE_WORDS[raw.slice(1, 3)] || raw;
    } else if (/^D[Rr]\.$/.test(raw) && /^[A-Z]/.test(nextAdj)) {
      norm = "Doctor";
    } else if (raw === "Prof." && /^[A-Z]/.test(nextAdj)) {
      norm = "Professor";
    } else if (/^(?:Mr\.|MR\.)$/.test(raw)) {
      norm = "Mister";
    } else if (/^(?:Ms\.|MS\.)$/.test(raw)) {
      norm = "Miss";
    } else if (/^(?:Mrs\.|MRS\.)$/.test(raw)) {
      norm = "Mrs";
    } else if (raw === "Jr.") {
      norm = "Junior";
    } else if (raw === "Sr.") {
      norm = "Senior";
    } else if (/^[Vv]s\.?$/.test(raw)) {
      norm = "versus";
    } else if (raw === "No." && /^\d/.test(nextAdj)) {
      norm = "number";
    } else if (raw === "St.") {
      if (/^[A-Z]/.test(nextAdj)) norm = "Saint";
      else if (/^[A-Z0-9]/.test(prevAdj)) norm = "Street";
      else norm = "Saint";
    } else if (/^[Ee]\.g\.$/.test(raw)) {
      norm = "E G";
    } else if (/^[Ii]\.e\.$/.test(raw)) {
      norm = "I E";
    } else if (/^[Ee]tc\.$/.test(raw)) {
      norm = "etc";
    } else if (raw === "U.S.A.") {
      norm = "U S A";
    } else if (raw === "U.S.") {
      norm = "U S";
    } else if (raw === "U.K.") {
      norm = "U K";
    } else if (raw === "Ph.D.") {
      norm = "P H D";
    } else if (/^[Aa]\.m\.$/.test(raw)) {
      norm = "A M";
    } else if (/^[Pp]\.m\.$/.test(raw)) {
      norm = "P M";
    } else if (raw === "Inc.") {
      norm = "Inc";
    } else if (raw === "Corp.") {
      norm = "Corp";
    } else if (raw === "Ltd.") {
      norm = "Limited";
    } else if (/^(Jan|Feb|Mar|Apr|Aug|Sept?|Oct|Nov|Dec)\.$/.test(raw) && /^\d{1,2}\b/.test(nextAdj)) {
      norm = MONTH_ABBR[raw.slice(0, -1)] || raw;
    } else if ((raw === "AM" || raw === "PM") && /\d$/.test(prevAdj)) {
      norm = raw === "AM" ? "A M" : "P M";
    } else if (/^(?:AD|BC|BCE|CE)$/.test(raw) && (/^\d{1,4}$/.test(prevAdj) || /^\d{1,4}$/.test(nextAdj))) {
      norm = raw.split("").join(" ");
    } else {
      const roman = expandRoman(raw, prevAdj, nextAdj);
      norm = roman ?? normalize_text(raw);
    }

    if (e._appendCurrencyUnit) {
      norm = `${norm} ${e._appendCurrencyUnit}`;
      delete e._appendCurrencyUnit;
    }
    e.spoken = norm;
  }

  // Ensure terminal punctuation matches whether this unit finishes a sentence or continues mid-sentence.
  // Full sentences without punctuation get "." for clean falling closure; non-final mid-sentence fragments
  // get "," for light continuing prosody (never a full-stop falling cadence).
  if (appendTerminal && entries.length > 0 && entries[entries.length - 1].kind === "word") {
    entries.push({ kind: "punct", text: isFinal ? "." : ",", charStart: text.length, charEnd: text.length });
  }

  let useMisaki = true;
  try {
    await loadLexicon(language);
  } catch {
    useMisaki = false;
  }

  if (!useMisaki) {
    const fallbackPs = await phonemizeEspeakFallback(text, language);
    return { phonemes: fallbackPs, wordSpans: [] };
  }

  return phonemizeEntries(entries, language, espeakRaw);
}
