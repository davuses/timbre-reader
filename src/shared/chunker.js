// Sentence segmentation, chunk capping, and speech-only citation/URL cleaning.
// Preserves exact character spans [start, end) into the source block for DOM range highlighting.

const MAX_CHUNK_CHARS = 300;
const SHORT_SENTENCE_MERGE_CHARS = 40;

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

    for (const [pattern, includeChar] of [
      [/[;:—–]\s[^;:—–]*$/, true],
      [/,\s[^,]*$/, true],
      [/\s\S*$/, false],
    ]) {
      const m = slice.match(pattern);
      if (m && m.index > minCut) {
        splitAt = m.index + (includeChar ? 1 : 0);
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

/** Segment text into synthesis-friendly chunks [{ start, end, text }]. */
export function chunkText(text) {
  const rawSpans = splitSentences(text).flatMap((s) => (s.end - s.start > MAX_CHUNK_CHARS ? splitLongSpan(text, s) : [s]));
  const merged = [];

  for (const s of rawSpans) {
    const prev = merged[merged.length - 1];
    if (prev && prev.end - prev.start < SHORT_SENTENCE_MERGE_CHARS && s.end - prev.start <= MAX_CHUNK_CHARS) {
      prev.end = s.end;
    } else {
      merged.push({ start: s.start, end: s.end });
    }
  }

  return merged
    .map((c) => ({ ...c, text: text.slice(c.start, c.end) }))
    .filter((c) => /[\p{L}\p{N}]/u.test(c.text));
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
