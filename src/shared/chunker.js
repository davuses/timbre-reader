// Sentence segmentation, chunk capping, and speech-only citation/URL cleaning.
// Preserves exact character spans [start, end) into the source block for DOM range highlighting.

const MAX_CHUNK_CHARS = 400;

const ABBREV_SET = new Set([
  "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "sgt", "col", "gen", "rep", "sen", "gov", "lt", "maj", "capt",
  "st", "mt", "ft", "etc", "co", "inc", "ltd", "corp", "dept", "vs", "no", "fig", "figs", "eq", "approx", "est",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "mon", "tue", "tues", "wed", "thu", "thur", "thurs", "fri", "sat", "sun",
  "e.g", "i.e", "u.s", "u.k", "ph.d", "a.m", "p.m",
]);

const TERMINAL_RUN_RE = /[.!?…]+["'”’)\]]*/g;

function endsWithAbbreviation(text, boundaryEnd) {
  let right = boundaryEnd - 1;
  while (right >= 0 && /[.!?…"'”’)\]]/.test(text[right])) right--;
  let left = right;
  while (left >= 0 && /[A-Za-z.]/.test(text[left])) left--;
  const token = text.slice(left + 1, right + 1).toLowerCase().replace(/\.$/, "");
  return Boolean(token && (token.length === 1 || ABBREV_SET.has(token)));
}

function trimSpan(text, start, end) {
  while (start < end && /\s/.test(text[start])) start++;
  while (end > start && /\s/.test(text[end - 1])) end--;
  return { start, end };
}

/** Split text into trimmed sentence spans [{ start, end }]. */
export function splitSentences(text) {
  const spans = [];
  let cursor = 0;
  TERMINAL_RUN_RE.lastIndex = 0;

  let match;
  while ((match = TERMINAL_RUN_RE.exec(text)) !== null) {
    const end = match.index + match[0].length;
    const leadPunct = match[0][0];
    const trailing = text.slice(end);
    const nextNonSpace = trailing.match(/^\s*(\S)/)?.[1] || "";

    if (nextNonSpace) {
      if (!/\s/.test(text[end])) continue; // keep decimals & hostnames intact (3.14, example.com)
      if (leadPunct === "." && (endsWithAbbreviation(text, end) || /[a-z]/.test(nextNonSpace))) continue;
    }

    const span = trimSpan(text, cursor, end);
    if (span.end > span.start) spans.push(span);
    cursor = end;
    if (!nextNonSpace) break;
  }

  if (cursor < text.length) {
    const tail = trimSpan(text, cursor, text.length);
    if (tail.end > tail.start) spans.push(tail);
  }
  return spans;
}

/** Break an over-long sentence along natural punctuation or word boundaries under MAX_CHUNK_CHARS. */
function splitLongSpan(text, span) {
  const result = [];
  let { start, end } = span;

  while (end - start > MAX_CHUNK_CHARS) {
    const slice = text.slice(start, start + MAX_CHUNK_CHARS);
    const minCut = Math.floor(MAX_CHUNK_CHARS * 0.4);
    let splitAt = -1;

    for (const [pattern, includePunct] of [
      [/[;:—–]["'”’)\]]*\s[^;:—–]*$/, true],
      [/,["'”’)\]]*\s[^,]*$/, true],
      [/\s\S*$/, false],
    ]) {
      const m = slice.match(pattern);
      if (m && m.index > minCut) {
        if (includePunct) {
          const wsRel = m[0].search(/\s/);
          splitAt = m.index + (wsRel > 0 ? wsRel : 1);
        } else {
          splitAt = m.index;
        }
        break;
      }
    }

    if (splitAt <= 0) splitAt = MAX_CHUNK_CHARS;
    const piece = trimSpan(text, start, start + splitAt);
    if (piece.end > piece.start) result.push(piece);
    start += splitAt;
    while (start < end && /\s/.test(text[start])) start++;
  }

  const rem = trimSpan(text, start, end);
  if (rem.end > rem.start) result.push(rem);
  return result;
}

/** Segment text into 1-sentence synthesis chunks [{ start, end, text }] (splitting only >400-char sentences). */
export function chunkText(text) {
  const rawSpans = splitSentences(text).flatMap((s) => (s.end - s.start > MAX_CHUNK_CHARS ? splitLongSpan(text, s) : [s]));

  return rawSpans
    .map((c) => ({ start: c.start, end: c.end, text: text.slice(c.start, c.end) }))
    .filter((c) => /[\p{L}\p{N}]/u.test(c.text));
}

/**
 * Split an over-budget sentence into balanced, natural sub-clauses under `maxChars` while preserving exact
 * `charOffset` into the original sentence (for word-level DOM highlight alignment) and classifying each
 * split boundary (`"sentence" | "strong" | "comma" | "conjunction" | "space" | "final"`).
 * Prioritizes real punctuation over bare-word splits so tight grammatical phrases stay intact.
 */
export function splitClauses(sentence, maxChars = 165) {
  if (!sentence || sentence.length <= maxChars) {
    return [{ text: sentence, charOffset: 0, boundary: "final" }];
  }
  const slices = [];
  const minHead = Math.min(40, Math.floor(maxChars * 0.25));
  const minTail = Math.min(40, Math.floor(maxChars * 0.25));
  const searchLimit = maxChars + 6;
  let cursor = 0;
  while (cursor < sentence.length && /\s/.test(sentence[cursor])) cursor++;

  const TIERS = [
    ["sentence", /[.!?…]+["'”’)\]]*\s/g],
    ["strong", /[;:—–]["'”’)\]]*\s/g],
    ["comma", /,["'”’)\]]*\s/g],
    [
      "conjunction",
      /\s(?:and|but|or|yet|so|while|when|where|which|because|although|though|before|after|since|until|unless)\s/gi,
    ],
  ];

  while (sentence.length - cursor > maxChars) {
    const rest = sentence.slice(cursor);
    const numParts = Math.ceil(rest.length / maxChars);
    const idealCut = Math.min(maxChars, Math.round(rest.length / numParts));
    const windowStr = rest.slice(0, searchLimit);
    let cutAt = -1;
    let boundaryKind = "space";

    for (const [kind, pattern] of TIERS) {
      pattern.lastIndex = 0;
      let bestDist = Infinity;
      let m;
      while ((m = pattern.exec(windowStr)) !== null) {
        const boundary = kind === "conjunction" ? m.index + 1 : m.index + m[0].length;
        if (boundary >= minHead && rest.length - boundary >= minTail && boundary <= maxChars + 4) {
          const dist = Math.abs(boundary - idealCut);
          if (dist < bestDist) {
            bestDist = dist;
            cutAt = boundary;
            boundaryKind = kind;
          }
        }
      }
      if (cutAt > 0) break;
    }

    // Fallback: whitespace closest to idealCut within maxChars so WebGPU never exceeds the VRAM bucket cap
    if (cutAt < 0) {
      let bestDist = Infinity;
      for (let idx = minHead; idx <= Math.min(maxChars, rest.length - minTail); idx++) {
        if (rest[idx] === " ") {
          const dist = Math.abs(idx + 1 - idealCut);
          if (dist < bestDist) {
            bestDist = dist;
            cutAt = idx + 1;
            boundaryKind = "space";
          }
        }
      }
      if (cutAt < 0) {
        const spaceIdx = rest.lastIndexOf(" ", maxChars);
        if (spaceIdx >= minHead && rest.length - spaceIdx >= 16) {
          cutAt = spaceIdx + 1;
          boundaryKind = "space";
        } else {
          break;
        }
      }
    }

    const segment = rest.slice(0, cutAt).trimEnd();
    if (segment) slices.push({ text: segment, charOffset: cursor, boundary: boundaryKind });
    cursor += cutAt;
    while (cursor < sentence.length && /\s/.test(sentence[cursor])) cursor++;
  }

  const tail = sentence.slice(cursor).trimEnd();
  if (tail) slices.push({ text: tail, charOffset: cursor, boundary: "final" });
  return slices.length ? slices : [{ text: sentence, charOffset: 0, boundary: "final" }];
}

// Speech-only cleanup patterns: inline citation brackets, parenthesized URLs, and bare URLs.
const INLINE_CITATION_RE =
  /\s*\[(?:\d{1,3}(?:\s*[,;–—-]\s*\d{1,3})*|[a-z]|citation needed|note\s*\d+|clarification needed|verification needed|edit|ref\.?\s*\d*)\]/gi;
const PAREN_URL_RE = /\s*\((?:https?:\/\/|www\.)[^\s)]+\)/gi;
const BARE_URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()[\]"']+/gi;

/** Return non-overlapping replacement edits [{ start, end, replace }] without mutating DOM offsets. */
export function cleanSpeechSpans(text, { skipCitations = true } = {}) {
  if (!skipCitations) return [];
  const edits = [];

  const collect = (regex, makeReplacement) => {
    regex.lastIndex = 0;
    let m;
    while ((m = regex.exec(text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (edits.some((e) => start < e.end && end > e.start)) continue;
      edits.push({ start, end, replace: makeReplacement(m[0]) });
    }
  };

  collect(PAREN_URL_RE, () => "");
  collect(INLINE_CITATION_RE, () => "");
  collect(BARE_URL_RE, (raw) => {
    try {
      const parsed = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
      return parsed.hostname.replace(/^www\./i, "").replace(/\./g, " dot ");
    } catch {
      return "";
    }
  });

  edits.sort((a, b) => a.start - b.start);
  return edits;
}

/** Produce clean spoken text with closed terminal prosody. */
export function toSpeechText(text, { skipCitations = true } = {}) {
  let out = text;
  if (skipCitations) {
    const edits = cleanSpeechSpans(out, { skipCitations: true });
    if (edits.length) {
      let buf = "";
      let pos = 0;
      for (const e of edits) {
        buf += out.slice(pos, e.start) + e.replace;
        pos = e.end;
      }
      out = buf + out.slice(pos);
    }
  }
  const normalized = out.replace(/\s+/g, " ").trim();
  if (!normalized) return normalized;
  return /[.!?…:;,]["'”’)\]]*$/.test(normalized) ? normalized : `${normalized}.`;
}
