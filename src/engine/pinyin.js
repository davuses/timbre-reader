// Zero-dependency Mandarin Pinyin G2P + contextual "Xi" disambiguation + curated non-Pinyin
// romanizations for Kokoro English voices (Apache-2.0).
//
// Phonological syllable inventory and initial/final decomposition adapted from:
// - kokorog2p (buchwandler/kokorog2p, Apache-2.0): zh/transcription.py & vocab.py
// - pinyin-to-ipa (MIT): canonical 408 ASCII Mandarin Pinyin syllable inventory
//
// Outputs strictly use US_ENGLISH_PHONEMES / GB_ENGLISH_PHONEMES (47-char Kokoro English sets)
// so English Kokoro voices (af_heart, bf_emma, etc.) articulate names naturally without
// raw Mandarin IPA consonant/vowel degradation.

const INITIAL_MAP_EN = {
  b: "b",
  p: "p",
  m: "m",
  f: "f",
  d: "d",
  t: "t",
  n: "n",
  l: "l",
  g: "ɡ",
  k: "k",
  h: "h",
  j: "ʤ",
  q: "ʧ",
  x: "ʃ",
  zh: "ʤ",
  ch: "ʧ",
  sh: "ʃ",
  r: "ɹ",
  z: "z",
  c: "ts",
  s: "s",
  "": "",
};

// English-Kokoro (US_ENGLISH_PHONEMES) finals; GB adaptations applied in syllablesToEnglishKokoro().
// Stressed/canonical -eng maps to ɛŋ (e.g. Deng -> dˈɛŋ, not dˈʌŋ).
const FINAL_MAP_EN_US = {
  a: "ɑ",
  ai: "I",
  an: "ɑn",
  ang: "ɑŋ",
  ao: "W",
  e: "ʌ",
  ei: "A",
  en: "ən",
  eng: "ɛŋ",
  er: "ɜɹ",
  i: "i",
  ia: "jɑ",
  ian: "jɛn",
  iang: "jɑŋ",
  iao: "jW",
  ie: "jɛ",
  in: "ɪn",
  ing: "ɪŋ",
  iong: "jʊŋ",
  iu: "ju",
  o: "O",
  ong: "ʊŋ",
  ou: "O",
  u: "u",
  ua: "wɑ",
  uai: "wI",
  uan: "wɑn",
  uang: "wɑŋ",
  ui: "wA",
  un: "wən",
  uo: "wO",
  v: "u",
  ve: "wɛ",
  van: "wɛn",
  vn: "ʊn",
};

// Canonical 408 legal ASCII Mandarin Pinyin syllables.
const LEGAL_SYLLABLES = new Set([
  "a","ai","an","ang","ao","e","ei","en","eng","er","o","ou",
  "ba","bai","ban","bang","bao","bei","ben","beng","bi","bian","biao","bie","bin","bing","bo","bu",
  "pa","pai","pan","pang","pao","pei","pen","peng","pi","pian","piao","pie","pin","ping","po","pou","pu",
  "ma","mai","man","mang","mao","me","mei","men","meng","mi","mian","miao","mie","min","ming","miu","mo","mou","mu",
  "fa","fan","fang","fe","fei","fen","feng","fo","fou","fu",
  "da","dai","dan","dang","dao","de","dei","den","deng","di","dia","dian","diao","die","ding","diu","dong","dou","du","duan","dui","dun","duo",
  "ta","tai","tan","tang","tao","te","teng","ti","tian","tiao","tie","ting","tong","tou","tu","tuan","tui","tun","tuo",
  "na","nai","nan","nang","nao","ne","nei","nen","neng","ni","nian","niang","niao","nie","nin","ning","niu","nong","nou","nu","nuan","nun","nuo","nv","nve",
  "la","lai","lan","lang","lao","le","lei","leng","li","lia","lian","liang","liao","lie","lin","ling","liu","lo","long","lou","lu","luan","lun","luo","lv","lve",
  "ga","gai","gan","gang","gao","ge","gei","gen","geng","gong","gou","gu","gua","guai","guan","guang","gui","gun","guo",
  "ka","kai","kan","kang","kao","ke","kei","ken","keng","kong","kou","ku","kua","kuai","kuan","kuang","kui","kun","kuo",
  "ha","hai","han","hang","hao","he","hei","hen","heng","hong","hou","hu","hua","huai","huan","huang","hui","hun","huo",
  "ji","jia","jian","jiang","jiao","jie","jin","jing","jiong","jiu","ju","juan","jue","jun",
  "qi","qia","qian","qiang","qiao","qie","qin","qing","qiong","qiu","qu","quan","que","qun",
  "xi","xia","xian","xiang","xiao","xie","xin","xing","xiong","xiu","xu","xuan","xue","xun",
  "zha","zhai","zhan","zhang","zhao","zhe","zhei","zhen","zheng","zhi","zhong","zhou","zhu","zhua","zhuai","zhuan","zhuang","zhui","zhun","zhuo",
  "cha","chai","chan","chang","chao","che","chen","cheng","chi","chong","chou","chu","chua","chuai","chuan","chuang","chui","chun","chuo",
  "sha","shai","shan","shang","shao","she","shei","shen","sheng","shi","shou","shu","shua","shuai","shuan","shuang","shui","shun","shuo",
  "ran","rang","rao","re","ren","reng","ri","rong","rou","ru","rua","ruan","rui","run","ruo",
  "za","zai","zan","zang","zao","ze","zei","zen","zeng","zi","zong","zou","zu","zuan","zui","zun","zuo",
  "ca","cai","can","cang","cao","ce","cei","cen","ceng","ci","cong","cou","cu","cuan","cui","cun","cuo",
  "sa","sai","san","sang","sao","se","sen","seng","si","song","sou","su","suan","sui","sun","suo",
  "wa","wai","wan","wang","wei","wen","weng","wo","wu",
  "ya","yan","yang","yao","ye","yi","yin","ying","yong","you","yu","yuan","yue","yun",
]);

// Curated high-frequency non-Pinyin Chinese/Cantonese/Wade-Giles romanizations (all OOV in Misaki).
export const NON_PINYIN_OVERRIDES_US = {
  Tsai: "tsˈI",
  Hsieh: "ʃjˈɛ",
  Hsu: "ʃˈu",
  Ng: "ˈɪŋ",
  Cheung: "ʧˈʌŋ",
};

export const NON_PINYIN_OVERRIDES_GB = {
  Tsai: "tsˈI",
  Hsieh: "ʃjˈɛ",
  Hsu: "ʃˈuː",
  Ng: "ˈɪŋ",
  Cheung: "ʧˈʌŋ",
};

/**
 * Segment an ASCII Pinyin string (optionally containing apostrophe syllable separators)
 * into legal Mandarin syllables using DP (fewest syllables, avoiding bare-vowel 2nd syllables).
 * Returns null if the string cannot be fully segmented without loss.
 * @param {string} raw
 * @returns {string[] | null}
 */
export function segmentPinyin(raw) {
  const s = raw.toLowerCase().replace(/’/g, "'");
  if (!/^[a-z']+$/.test(s)) return null;
  if (s.includes("'")) {
    const parts = s.split("'").filter(Boolean);
    if (parts.length < 2) return null;
    const out = [];
    for (const p of parts) {
      const seg = segmentPinyin(p);
      if (!seg) return null;
      out.push(...seg);
    }
    return out;
  }
  const n = s.length;
  const dp = new Array(n + 1).fill(null);
  dp[0] = [];
  for (let i = 1; i <= n; i++) {
    let best = null;
    for (let len = Math.min(6, i); len >= 1; len--) {
      const prev = dp[i - len];
      if (!prev) continue;
      const syl = s.slice(i - len, i);
      if (!LEGAL_SYLLABLES.has(syl)) continue;
      const cand = [...prev, syl];
      if (!best || cand.length < best.length) {
        best = cand;
      } else if (cand.length === best.length) {
        const candBare = cand.slice(1).filter((x) => /^[aeo]/.test(x)).length;
        const bestBare = best.slice(1).filter((x) => /^[aeo]/.test(x)).length;
        if (candBare < bestBare) best = cand;
      }
    }
    dp[i] = best;
  }
  return dp[n];
}

/**
 * Decompose a canonical Pinyin syllable into strict [initial, final].
 * @param {string} syl
 * @returns {[string, string]}
 */
function splitInitialFinal(syl) {
  if (syl.startsWith("y")) {
    if (syl === "yi") return ["", "i"];
    if (syl === "yin") return ["", "in"];
    if (syl === "ying") return ["", "ing"];
    if (syl === "yu") return ["", "v"];
    if (syl === "yue") return ["", "ve"];
    if (syl === "yuan") return ["", "van"];
    if (syl === "yun") return ["", "vn"];
    if (syl === "you") return ["", "iu"];
    if (syl === "yong") return ["", "iong"];
    return ["", "i" + syl.slice(1)];
  }
  if (syl.startsWith("w")) {
    if (syl === "wu") return ["", "u"];
    if (syl === "wei") return ["", "ui"];
    if (syl === "wen") return ["", "un"];
    if (syl === "weng") return ["", "ong"];
    return ["", "u" + syl.slice(1)];
  }
  let init = "";
  let fin = syl;
  for (const cand of ["zh", "ch", "sh"]) {
    if (syl.startsWith(cand)) {
      init = cand;
      fin = syl.slice(2);
      break;
    }
  }
  if (!init && /^[bpmfdtnlgkhjqxrzcs]/.test(syl)) {
    init = syl[0];
    fin = syl.slice(1);
  }
  // After j, q, x, orthographic u represents ü (v)
  if ((init === "j" || init === "q" || init === "x") && fin.startsWith("u")) {
    fin = "v" + fin.slice(1);
  }
  return [init, fin];
}

function insertStress(seg, mark) {
  const m = seg.match(/^([bcdfɡhklmnpstvwzɹʃʒʧʤj]*)(.+)$/);
  return m ? m[1] + mark + m[2] : seg;
}

/**
 * Convert segmented Pinyin syllables to English-Kokoro IPA
 * (strictly US_ENGLISH_PHONEMES / GB_ENGLISH_PHONEMES).
 * @param {string[]} syllables
 * @param {boolean} [british=false]
 * @returns {string}
 */
export function syllablesToEnglishKokoro(syllables, british = false) {
  // 2-syllable Xiao- compounds (e.g. Xiaoping -> ʃˌWpˈɪŋ) use secondary+primary stress
  // to prevent "shopping"-like reduction, while brand name Xiaomi stays ʃˈWmi.
  const xiaoCompoundStress =
    syllables.length === 2 && syllables[0] === "xiao" && syllables[1] !== "mi";

  const parts = syllables.map((syl, idx) => {
    const [init, fin] = splitInitialFinal(syl);
    const iPh = INITIAL_MAP_EN[init] ?? "";
    let fPh;

    if (fin === "i" && (init === "zh" || init === "ch" || init === "sh" || init === "r")) {
      fPh = british ? "ɜː" : "ɜɹ";
    } else if (fin === "i" && (init === "z" || init === "c" || init === "s")) {
      fPh = "ɪ";
    } else if (fin === "iao" && (init === "j" || init === "q" || init === "x")) {
      // English listeners hear Xiao/Qiao/Jiao more naturally as ʃW / ʧW without an awkward ʃjW cluster
      fPh = "W";
    } else if (fin === "o" && (init === "b" || init === "p" || init === "m" || init === "f")) {
      fPh = british ? "wQ" : "wO";
    } else if (syl === "yi" || syl === "yin" || syl === "ying") {
      fPh = syl === "yi" ? "ji" : syl === "yin" ? "jɪn" : "jɪŋ";
    } else if (syl === "yu" || syl === "yue" || syl === "yuan" || syl === "yun") {
      fPh = syl === "yu" ? "ju" : syl === "yue" ? "jwɛ" : syl === "yuan" ? "jwɛn" : "jʊn";
    } else if (fin === "e" && syllables.length > 1 && idx > 0) {
      fPh = "ə";
    } else if (fin === "e" && (init === "z" || init === "d" || init === "h")) {
      fPh = "ə";
    } else {
      fPh = FINAL_MAP_EN_US[fin] ?? "";
      if (british) {
        fPh = fPh.replace(/O/g, "Q").replace(/ɜɹ/g, "ɜː").replace(/ɑ/g, "ɑː");
      }
    }

    const seg = iPh + fPh;
    if (xiaoCompoundStress) {
      return insertStress(seg, idx === 0 ? "ˌ" : "ˈ");
    }
    if (idx === 0) {
      return insertStress(seg, "ˈ");
    }
    return seg;
  });
  return parts.join("");
}

// Conservative, context-sensitive Pinyin detection (strictly OOV-only except disambiguated "Xi").

const STRONG_SYL_CUE_RE =
  /^(?:zh[aeiou]|qi(?:a|an|ang|ao|e|n|ng|ong|u)?$|xi(?:a|an|ang|ao|e|n|ng|ong|u)$|xu(?:an|e|n)?$)/;

const SINGLE_SYL_UO_RE = /^(?:g|k|h|z|l|zh|ch|sh)uo$/;

const CHINESE_SURNAMES = new Set([
  "Zhang","Wang","Li","Liu","Chen","Yang","Huang","Zhao","Wu","Zhou","Xu","Sun","Ma","Zhu",
  "Hu","Guo","He","Gao","Lin","Luo","Zheng","Liang","Xie","Song","Tang","Deng","Feng","Cao",
  "Peng","Zeng","Xiao","Tian","Dong","Yuan","Pan","Yu","Cai","Jiang","Du","Ye","Cheng","Su",
  "Wei","Lu","Ding","Ren","Shen","Yao","Qian","Xi","Kuo","Huo","Zuo","Chou","Chang","Tsai","Hsieh","Hsu",
]);

const AMBIGUOUS_SURNAMES = new Set([
  "He","Sun","Long","Song","May","Can","Ma","Pan","Fan","Tan","Han","Lin","Du","Ye","Su","Yu",
]);

const CURATED_OOV_SURNAMES = new Set([
  "Liu","Qiu","Xie","Zeng","Peng","Deng","Cao","Cai","Qiao","Xue","Zou","Cui","Sui",
]);

const XI_TITLE_PREV_RE =
  /^(?:President|Chairman|Leader|Premier|Minister|General|Secretary|Comrade|Mister|Miss|Doctor|Professor|Mr\.?|Mrs\.?|Ms\.?|Dr\.?|Prof\.?)$/i;

const XI_VERB_NEXT_RE =
  /^(?:said|says|met|told|urged|warned|visited|addressed|pledged|vowed|called|wants|wanted|has|had|spoke|plans|hopes|seeks|arrived|traveled|travelled|signed|ordered|backed|pushed|launched|announced|led|leads|faces|took|made|held)$/i;

const XI_GREEK_CONTEXT_RE =
  /\b(?:greek|letter|alphabet|omicron|nu|pi|sigma|lambda|delta|alpha|beta|gamma|theta|zeta|eta|chi|psi|omega|rho|tau|phi|kappa|mu|epsilon|baryon|particle|equation|variable|denote|denotes|symbol|fraternity|sorority|chapter|math|mathematics|uppercase|lowercase)\b/i;

/**
 * Determine whether a capitalized "Xi" / "Xi's" / "Xi’s" token refers to the Chinese surname
 * rather than the Greek letter Xi.
 * @param {string} raw
 * @param {string} prevWord
 * @param {string} nextWord
 * @param {string} fullClauseText
 * @returns {boolean}
 */
export function isChineseXiContext(raw, prevWord, nextWord, fullClauseText) {
  if (!/^Xi(?:['’]s)?$/.test(raw)) return false;
  if (XI_GREEK_CONTEXT_RE.test(fullClauseText)) return false;
  if (prevWord && XI_TITLE_PREV_RE.test(prevWord)) return true;
  if (nextWord && XI_VERB_NEXT_RE.test(nextWord)) return true;
  if (nextWord && /^[A-Z][a-z]+(?:['’]s)?$/.test(nextWord)) {
    const cleanNext = nextWord.replace(/['’]s$/, "");
    const seg = segmentPinyin(cleanNext);
    if (seg && seg.length >= 1 && seg.length <= 2) return true;
  }
  return false;
}

/**
 * Decide whether an OOV capitalized word should be handled as Mandarin Pinyin.
 * Never triggers on lowercase words or words already in Misaki's English dictionary.
 * @param {string} word
 * @param {string} prevWord
 * @param {string} nextWord
 * @param {(w: string) => boolean} isInEnglishDict
 * @returns {{syllables: string[], possessive: boolean, reason: string} | null}
 */
export function detectOovPinyin(word, prevWord, nextWord, isInEnglishDict) {
  let base = word;
  let possessive = false;
  if (/['’]s$/.test(word) && word.length >= 4) {
    base = word.slice(0, -2);
    possessive = true;
  }
  if (!/^[A-Z][a-z]+(?:['’][a-z]+)?$/.test(base)) return null;
  if (isInEnglishDict(base)) return null;

  const syllables = segmentPinyin(base);
  if (!syllables || syllables.length === 0 || syllables.length > 3) return null;

  const hasApostrophe = /['’]/.test(base);
  // Reject un-apostrophized bare-vowel 2nd/3rd syllables (blocks Sean, Cano, Juana, Mateo)
  if (!hasApostrophe && syllables.slice(1).some((s) => /^[aeo]/.test(s))) return null;

  // Guard Slavic zh- + -ya diminutives (e.g. Zhenya) from triggering strong-pinyin-cue
  const isSlavicZhYa = syllables.length === 2 && /^zh/.test(syllables[0]) && syllables[1] === "ya";

  // Rule 1: Strong unambiguous Pinyin orthographic cue
  if (!isSlavicZhYa && syllables.some((s) => STRONG_SYL_CUE_RE.test(s))) {
    return { syllables, possessive, reason: "strong-pinyin-cue" };
  }
  // Rule 2: Single-syllable -uo surname (Guo, Kuo, Huo, Zuo, Luo)
  if (syllables.length === 1 && SINGLE_SYL_UO_RE.test(syllables[0])) {
    return { syllables, possessive, reason: "single-syl-uo" };
  }
  // Rule 3: Apostrophe-separated Pinyin (Xi'an, Chang'an, Yan'an)
  if (
    hasApostrophe &&
    syllables.length >= 2 &&
    (syllables[0] === "xi" || CHINESE_SURNAMES.has(base.split(/['’]/)[0]))
  ) {
    return { syllables, possessive, reason: "apostrophe-pinyin" };
  }
  // Rule 4: Contextual adjacency to a non-ambiguous Chinese surname (e.g. Zhang Yiming, Hu Jintao)
  const prevClean = (prevWord || "").replace(/['’]s$/, "");
  const nextClean = (nextWord || "").replace(/['’]s$/, "");
  const nonAmbiguousSurname = (s) => CHINESE_SURNAMES.has(s) && !AMBIGUOUS_SURNAMES.has(s);
  if (syllables.length === 2 && (nonAmbiguousSurname(prevClean) || nonAmbiguousSurname(nextClean))) {
    return { syllables, possessive, reason: "surname-context" };
  }
  // Rule 5: High-frequency unambiguous OOV single-syllable Chinese surnames
  if (syllables.length === 1 && CURATED_OOV_SURNAMES.has(base)) {
    return { syllables, possessive, reason: "curated-oov-surname" };
  }
  return null;
}
