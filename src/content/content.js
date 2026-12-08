// Content script: extracts readable text, maps sentences back to DOM ranges for highlighting,
// implements the element picker and the floating mini player.
import { Readability, isProbablyReaderable } from "@mozilla/readability";
import { chunkText } from "../shared/chunker.js";
import { DEFAULT_SETTINGS, saveSettings } from "../shared/settings.js";

{
  const prev = window.__timbreInstance || window.__kokoroReaderInstance;
  let alive = false;
  try {
    alive = !!(prev && prev.alive());
  } catch {}
  if (!alive) {
    try {
      prev?.teardown?.();
    } catch {}
    main();
  }
}

function main() {
  const HOST_TAG = "timbre-player-ui";
  const ac = new AbortController();
  const { signal } = ac;
  const isAlive = () => {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  };
  const instance = {
    alive: isAlive,
    teardown() {
      ac.abort();
      document.querySelectorAll(`${HOST_TAG}, kokoro-reader-ui`).forEach((n) => n.remove());
      document.querySelectorAll(".timbre-pick-overlay, .timbre-pick-label, .kokoro-reader-pick-overlay, .kokoro-reader-pick-label").forEach((n) => n.remove());
      document.documentElement.classList.remove("timbre-picking", "kokoro-reader-picking");
      try {
        for (const name of [
          "timbre-current", "timbre-block", "timbre-current-dark", "timbre-block-dark", "timbre-word", "timbre-word-dark",
          "kokoro-reader-current", "kokoro-reader-block", "kokoro-reader-current-dark", "kokoro-reader-block-dark", "kokoro-reader-word", "kokoro-reader-word-dark",
        ]) {
          CSS.highlights?.delete(name);
        }
      } catch {}
    },
  };
  window.__timbreInstance = instance;
  const HL_CURRENT = "timbre-current";
  const HL_BLOCK = "timbre-block";
  const HL_CURRENT_DARK = "timbre-current-dark";
  const HL_BLOCK_DARK = "timbre-block-dark";
  const HL_WORD = "timbre-word";
  const HL_WORD_DARK = "timbre-word-dark";

  let settings = { ...DEFAULT_SETTINGS };
  chrome.storage.local.get("settings").then((s) => (settings = { ...DEFAULT_SETTINGS, ...(s.settings || {}) })).catch(() => {});
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === "local" && changes.settings) {
      settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
      if (!settings.wordHighlight) clearWordHighlight();
    }
  });

  /** Current extracted document: blocks + chunks. */
  let doc = null;
  let lastPlayerState = null;
  let lastContext = { x: 0, y: 0, target: null };
  document.addEventListener(
    "contextmenu",
    (e) => {
      if (!isAlive()) return instance.teardown();
      lastContext = { x: e.clientX, y: e.clientY, target: e.target };
    },
    { capture: true, signal },
  );

  // =====================================================================
  // Text extraction
  // =====================================================================
  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "MATH", "CANVAS", "VIDEO", "AUDIO", "IFRAME", "OBJECT", "EMBED",
    "SELECT", "TEXTAREA", "INPUT", "BUTTON", "OPTION", "DATALIST", "HEAD", "META", "LINK", "TITLE", HOST_TAG.toUpperCase(),
  ]);
  const STRUCTURAL_TAGS = new Set(["NAV", "HEADER", "FOOTER", "ASIDE", "MENU", "DIALOG"]);
  const STRUCTURAL_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "menu", "menubar", "toolbar", "search", "dialog", "alertdialog", "tablist", "tooltip"]);
  const BLOCK_DISPLAYS = new Set(["block", "flex", "grid", "list-item", "table", "table-row", "table-cell", "table-caption", "table-row-group", "table-header-group", "table-footer-group", "flow-root", "inline-flex", "inline-grid", "inline-table", "-webkit-box"]);

  const styleCache = new WeakMap();
  function cs(el) {
    let s = styleCache.get(el);
    if (!s) {
      s = getComputedStyle(el);
      styleCache.set(el, s);
    }
    return s;
  }

  function isHiddenEl(el) {
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return true;
    const s = cs(el);
    if (s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse") return true;
    return false;
  }

  function isBlockLevel(el) {
    const d = cs(el).display;
    return BLOCK_DISPLAYS.has(d) || el.tagName === "BR";
  }

  function hasBlockDescendant(el) {
    const all = el.getElementsByTagName("*");
    const n = Math.min(all.length, 300);
    for (let i = 0; i < n; i++) if (isBlockLevel(all[i])) return true;
    return false;
  }

  /** Whitespace-collapsing text accumulator that remembers the source node/offset of every char. */
  function makeAcc() {
    return { chars: [], nodes: [], offs: [] };
  }
  function accAppend(acc, node, str, from, to) {
    for (let i = from; i < to; i++) {
      const ch = str[i];
      if (ch === " " || ch === "\n" || ch === "\t" || ch === "\r" || ch === " " || ch === "\f" || ch === "\v" || ch === "​") {
        if (acc.chars.length && acc.chars[acc.chars.length - 1] !== " ") {
          acc.chars.push(" ");
          acc.nodes.push(node);
          acc.offs.push(i);
        }
      } else {
        acc.chars.push(ch);
        acc.nodes.push(node);
        acc.offs.push(i);
      }
    }
  }
  function accSpace(acc, node) {
    if (acc.chars.length && acc.chars[acc.chars.length - 1] !== " ") {
      acc.chars.push(" ");
      acc.nodes.push(node);
      acc.offs.push(0);
    }
  }
  function accFinish(acc) {
    while (acc.chars.length && acc.chars[acc.chars.length - 1] === " ") {
      acc.chars.pop();
      acc.nodes.pop();
      acc.offs.pop();
    }
    return { text: acc.chars.join(""), nodes: acc.nodes, offs: acc.offs };
  }

  const HARD_BOILERPLATE_RE =
    /\b(mw-editsection|mw-jump-link|navbox|reflist|references|infobox|toc|table-of-contents|disqus|comment-list|comments-section|comment-actions|cookie-banner|cookie-consent|author-module|author-bio|about-the-author|button-wrapper)\b/i;
  const SOFT_BOILERPLATE_RE =
    /\b(comment|comments|related|recommended|read-next|more-stories|newsletter|subscribe|signup|sign-up|share|social|promo|sponsor|advert|ad-slot|cookie|consent|breadcrumb|author-bio|byline|tag-list|tags|pagination|pager|sidebar)\b/i;
  const OK_CONTENT_RE = /\b(article|body|content|entry|main|post|story|prose|markdown|column)\b/i;
  const TRAILING_STOP_RE =
    /^(related\s+(articles|posts|stories|reading|content)|recommended(\s+for\s+you)?|read\s+next|more\s+(from\b.*|stories|like\s+this)|comments?(\s*\(\d+\))?|leave\s+a\s+(comment|reply)|subscribe(\s+to\b.*)?|sign\s+up(\s+for\b.*)?|references|external\s+links|see\s+also|further\s+reading)$/i;
  const COPYRIGHT_FOOTER_RE = /^copyright\s*(?:©|\(c\))?\s*\d{4}\b.*all\s+rights\s+reserved/i;
  const CTA_LINK_TEXT_RE = /^(?:subscribe|share|sign\s*up|log\s*in|sign\s*in|gift\s+(?:this\s+)?article|copy\s+link|print|save)$/i;
  const PROTECTED_TAGS = new Set(["ARTICLE", "MAIN", "P", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6"]);

  function elSig(el) {
    const cls = typeof el.className === "string" ? el.className : "";
    const testId = el.getAttribute?.("data-testid") || "";
    return `${cls} ${el.id || ""} ${testId}`;
  }

  function paragraphChars(el) {
    let n = 0;
    const ps = el.querySelectorAll ? el.querySelectorAll("p") : [];
    for (const p of ps) {
      const t = (p.textContent || "").trim();
      if (t.length >= 40) n += t.length;
    }
    return n;
  }

  function linkDensityOf(el) {
    const text = (el.textContent || "").trim();
    if (!text.length) return 0;
    let linkLen = 0;
    for (const a of el.querySelectorAll("a")) linkLen += (a.textContent || "").trim().length;
    return Math.min(1, linkLen / text.length);
  }

  function hasProseParagraph(el) {
    for (const p of el.querySelectorAll("p")) {
      const t = (p.textContent || "").trim();
      if (t.length >= 120 && /[.!?]/.test(t)) return true;
    }
    return false;
  }

  const PHOTO_CREDIT_RE =
    /^(?:photo|image|credit|photograph|illustration|source|via|picture)\s*(?:by|:|credit)|\b(?:getty images|reuters|associated press|ap photo|shutterstock|alamy|afp|bloomberg|epa-efe)\b/i;

  const INLINE_UNWRAP_TAGS = new Set([
    "SPAN", "FONT", "B", "I", "EM", "STRONG", "SMALL", "MARK", "ABBR", "TIME", "SUB", "SUP", "CODE", "KBD", "CITE", "Q", "U", "S",
  ]);

  /**
   * Collect readable blocks under `root`.
   * @param {Element} root
   * @param {{mode:'smart'|'all', range?:Range, allow?:{kept:Set<Element>, ancestors:Set<Element>}|null}} opts
   */
  function collectBlocks(root, { mode = "smart", range = null, allow = null } = {}) {
    const blocks = [];
    const seenTexts = new Set();
    const isSmart = mode === "smart" && !range;
    const smartRoot = isSmart && !allow && (root === document.body || root === document.documentElement);
    const rootPChars = isSmart && !allow ? Math.max(1, paragraphChars(root)) : 1;
    const host = document.querySelector(HOST_TAG);
    let proseBlocks = 0;
    let proseChars = 0;
    let stoppedTrailing = false;

    function isBoilerplateContainer(el) {
      if (!isSmart || allow || PROTECTED_TAGS.has(el.tagName)) return false;
      const sig = elSig(el);
      if (HARD_BOILERPLATE_RE.test(sig)) {
        // Guard: never drop a container holding >= 35% of the root's paragraph prose
        if (paragraphChars(el) >= rootPChars * 0.35) return false;
        return true;
      }
      if (SOFT_BOILERPLATE_RE.test(sig) && !OK_CONTENT_RE.test(sig)) {
        if (paragraphChars(el) < rootPChars * 0.25) return true;
      }
      // Link-density guard (works even on obfuscated Tailwind / CSS-module "Related Stories" cards)
      if (/^(DIV|SECTION|UL|OL)$/.test(el.tagName)) {
        const links = el.querySelectorAll("a");
        if (links.length >= 3 && linkDensityOf(el) > 0.55 && !hasProseParagraph(el) && paragraphChars(el) < rootPChars * 0.25) {
          return true;
        }
      }
      return false;
    }

    function skipEl(el, inKeptInline = false) {
      if (el === host || SKIP_TAGS.has(el.tagName)) return true;
      if (el.classList?.contains("timbre-pick-overlay") || el.classList?.contains("timbre-pick-label")) return true;
      if (isHiddenEl(el)) return true;
      if (range && !range.intersectsNode(el)) return true;
      if (!settings.readCode && el.tagName === "PRE") return true;
      if (isSmart && (el.tagName === "A" || el.getAttribute("role") === "button")) {
        const txt = (el.textContent || "").trim();
        if (txt.length <= 24 && CTA_LINK_TEXT_RE.test(txt)) return true;
      }
      if (allow) {
        if (!PROTECTED_TAGS.has(el.tagName) && HARD_BOILERPLATE_RE.test(elSig(el))) return true;
        if (el.tagName === "FIGCAPTION") {
          const cap = (el.textContent || "").trim();
          if (cap.length <= 160 && PHOTO_CREDIT_RE.test(cap)) return true;
        }
        if (allow.kept.has(el) || allow.ancestors.has(el)) return false;
        if (inKeptInline && INLINE_UNWRAP_TAGS.has(el.tagName)) return false;
        return true;
      }
      const role = el.getAttribute("role");
      if (smartRoot && (STRUCTURAL_TAGS.has(el.tagName) || (role && STRUCTURAL_ROLES.has(role)))) return true;
      if (!smartRoot && isSmart && (STRUCTURAL_TAGS.has(el.tagName) || (role && STRUCTURAL_ROLES.has(role)))) return true;
      if (isBoilerplateContainer(el)) return true;
      return false;
    }

    function addTextNode(acc, node) {
      const str = node.nodeValue;
      let from = 0;
      let to = str.length;
      if (range) {
        if (!range.intersectsNode(node)) return;
        if (node === range.startContainer) from = range.startOffset;
        if (node === range.endContainer) to = range.endOffset;
      }
      accAppend(acc, node, str, from, to);
    }

    /** Inline UI chrome that shouldn't be spoken: footnote markers, [1] citations, short non-selectable widgets. */
    function isInlineNoise(el) {
      const text = el.textContent.trim();
      if (settings.skipCitations !== false) {
        const tag = el.tagName;
        const cls = typeof el.className === "string" ? el.className : "";
        const role = el.getAttribute("role") || "";
        const href = tag === "A" ? el.getAttribute("href") || "" : "";
        if (role === "doc-noteref" || /\b(reference|footnote-ref|footnote-link|cite-ref|mw-editsection)\b/i.test(cls)) {
          return true;
        }
        if (tag === "A" && /^#(fn|footnote|cite|note|ref|endnote)/i.test(href) && text.length <= 12) {
          return true;
        }
        if (tag === "SUP") {
          if (/^\[[^\]]{1,40}\]$/.test(text)) return true; // [12], [citation needed]
          if (/^[*†‡§¶]+$/.test(text)) return true; // footnote symbols
          // Numeric superscripts that are links or citation references (preserves plain math like x^2 / 10^6)
          if (/^\d{1,3}(?:[,–-]\d{1,3})*$/.test(text) && (el.querySelector("a") || el.closest("a") || /\b(fn|cite|ref|note)\b/i.test(`${cls} ${el.id || ""}`))) {
            return true;
          }
        }
      }
      if (text.length <= 40) {
        const s = cs(el);
        if (s.userSelect === "none" || s.webkitUserSelect === "none") return true;
      }
      return false;
    }

    /** Inline elements laid out as boxes (inline-block, or with horizontal spacing) act as word boundaries. */
    function isSpacedInline(el) {
      const s = cs(el);
      if (s.display === "inline-block" || s.display === "inline-flex" || s.display === "inline-grid") return true;
      return parseFloat(s.marginLeft) >= 3 || parseFloat(s.paddingLeft) >= 3 || parseFloat(s.marginRight) >= 3 || parseFloat(s.paddingRight) >= 3;
    }

    function addInline(acc, el, inKeptInline = false) {
      if (skipEl(el, inKeptInline)) return;
      if (el.tagName === "BR") {
        accSpace(acc, el);
        return;
      }
      if (isInlineNoise(el)) return;
      const spaced = isSpacedInline(el);
      if (spaced) accSpace(acc, el);
      for (const child of renderedChildren(el)) {
        if (child.nodeType === Node.TEXT_NODE) addTextNode(acc, child);
        else if (child.nodeType === Node.ELEMENT_NODE) addInline(acc, child, inKeptInline);
      }
      if (spaced) accSpace(acc, el);
    }

    function pushBlock(container, run) {
      const inKeptInline = Boolean(allow && allow.kept.has(container));
      const acc = makeAcc();
      for (const node of run) {
        if (node.nodeType === Node.TEXT_NODE) addTextNode(acc, node);
        else addInline(acc, node, inKeptInline);
      }
      const b = accFinish(acc);
      if (!/[\p{L}\p{N}]/u.test(b.text)) return;
      // Skip visually-hidden "screen-reader only" text (1×1 clipped boxes) and text that isn't rendered at all.
      const r = container.getBoundingClientRect();
      const isContents = cs(container).display === "contents";
      if (!isContents && r.width <= 1 && r.height <= 1) return;
      let rr = null;
      try {
        rr = rangeForNodes(b).getBoundingClientRect();
      } catch {}
      if (rr) {
        if (rr.width === 0 && rr.height === 0) return; // not rendered
        // Positioned off the page (left:-9999px style hiding).
        if (rr.right + window.scrollX <= 0 || rr.bottom + window.scrollY <= 0) return;
        if (isClippedAway(container, rr)) return;
      }
      // Identical copies (mobile/desktop variants, sticky duplicate titles) would be read twice.
      if (b.text.length >= 30) {
        if (seenTexts.has(b.text)) return;
        seenTexts.add(b.text);
      }
      // Skip standalone copyright footer notices (e.g. "Copyright © 2026 Dow Jones... All Rights Reserved. <hash>")
      if (isSmart && b.text.length <= 240 && COPYRIGHT_FOOTER_RE.test(b.text.trim())) return;
      // Trailing boilerplate heading cutoff ("Related Articles", "Comments", "Read Next", "References", etc.)
      // Only fires after real article prose has been collected; preserves "Related Work" / "Discussion".
      if (isSmart && /^H[1-6]$/.test(container.tagName) && proseBlocks >= 2 && proseChars >= 200) {
        if (TRAILING_STOP_RE.test(b.text.trim())) {
          stoppedTrailing = true;
          return;
        }
      }
      if (!/^H[1-6]$/.test(container.tagName) && b.text.length >= 40) {
        proseBlocks++;
        proseChars += b.text.length;
      }
      blocks.push({ el: container, ...b });
    }

    /** True when an overflow-hidden ancestor's box doesn't intersect the text at all (collapsed accordions, carousels, height:0 wrappers). */
    function isClippedAway(el, rr) {
      let n = el;
      let depth = 0;
      while (n && n !== document.body && n !== document.documentElement && depth++ < 12) {
        const s = cs(n);
        if (s.overflowX !== "visible" || s.overflowY !== "visible" || s.clipPath !== "none" || (s.clip && s.clip !== "auto")) {
          const ar = n.getBoundingClientRect();
          const hiddenY = s.overflowY !== "visible" && (ar.height === 0 || rr.bottom <= ar.top || rr.top >= ar.bottom);
          const hiddenX = s.overflowX !== "visible" && (ar.width === 0 || rr.right <= ar.left || rr.left >= ar.right);
          if (hiddenY || hiddenX) return true;
        }
        n = n.parentElement;
      }
      return false;
    }

    /** Children in rendered order: open shadow roots and <slot> assignments are followed. */
    function renderedChildren(el) {
      if (el.shadowRoot) return [...el.shadowRoot.childNodes];
      if (el.tagName === "SLOT") {
        const assigned = el.assignedNodes({ flatten: true });
        if (assigned.length) return assigned;
      }
      return [...el.childNodes];
    }

    function visit(el, isRoot = false) {
      if (stoppedTrailing) return;
      // Check trailing boilerplate headings ("References", "See also", "External links", "Comments")
      // BEFORE allow-list skipping so headings stripped by Readability still cut off trailing lists/citations.
      if (isSmart && !isRoot && proseBlocks >= 2 && proseChars >= 200 && !isHiddenEl(el)) {
        const headingEl = /^H[1-6]$/.test(el.tagName)
          ? el
          : el.children.length <= 3
            ? el.querySelector(":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6")
            : null;
        if (headingEl && !isHiddenEl(headingEl)) {
          const headingTxt = (headingEl.textContent || "").replace(/\[edit\]/gi, "").trim();
          if (TRAILING_STOP_RE.test(headingTxt)) {
            stoppedTrailing = true;
            return;
          }
        }
      }
      if (!isRoot && skipEl(el)) return;
      let run = [];
      const flush = () => {
        if (!stoppedTrailing && run.length && (!allow || allow.kept.has(el))) pushBlock(el, run);
        run = [];
      };
      for (const child of renderedChildren(el)) {
        if (stoppedTrailing) break;
        if (child.nodeType === Node.TEXT_NODE) {
          run.push(child);
          continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) continue;
        if (child.tagName === "BR") {
          run.push(child);
          continue;
        }
        if (SKIP_TAGS.has(child.tagName)) {
          flush();
          continue;
        }
        if (isBlockLevel(child) || cs(child).display === "contents" || hasBlockDescendant(child)) {
          flush();
          if (!stoppedTrailing) visit(child);
        } else {
          run.push(child);
        }
      }
      flush();
    }

    visit(root, true);
    return blocks;
  }

  function rangeForNodes(b) {
    const r = new Range();
    r.setStart(b.nodes[0], b.offs[0]);
    r.setEnd(b.nodes[b.nodes.length - 1], b.offs[b.nodes.length - 1] + 1);
    return r;
  }

  /** Find the main article container for "smart" mode using Readability-style paragraph & link density scoring. */
  function findMainRoot() {
    const body = document.body;
    const candidateSet = new Set(
      document.querySelectorAll(
        "article, main, [role=main], [itemprop=articleBody], .post-content, .entry-content, .article-body, #content, #main",
      ),
    );
    // Also score immediate parent containers of substantial <p> elements (covers non-semantic divs / SPAs)
    for (const p of document.querySelectorAll("p")) {
      if ((p.textContent || "").trim().length >= 80 && p.parentElement && p.parentElement !== body) {
        candidateSet.add(p.parentElement);
      }
    }

    let best = null;
    let bestScore = 0;
    let bestPChars = 0;
    for (const c of candidateSet) {
      if (c === body || c === document.documentElement || isHiddenEl(c)) continue;
      const sig = elSig(c);
      if (HARD_BOILERPLATE_RE.test(sig) && !PROTECTED_TAGS.has(c.tagName)) continue;
      if (STRUCTURAL_TAGS.has(c.tagName)) continue;

      const pChars = paragraphChars(c);
      const rawLen = (c.innerText || "").trim().length;
      if (pChars < 160 && rawLen < 400) continue;

      const ld = linkDensityOf(c);
      let bonus = 1.0;
      if (c.tagName === "ARTICLE" || c.matches?.("[itemprop=articleBody], .post-content, .entry-content, .article-body")) {
        bonus = 1.35;
      } else if (c.tagName === "MAIN" || c.getAttribute("role") === "main") {
        bonus = 1.15;
      }
      const baseText = pChars >= 160 ? pChars : rawLen * 0.5;
      const score = baseText * (1 - Math.min(0.85, ld)) * bonus;
      if (score > bestScore) {
        best = c;
        bestScore = score;
        bestPChars = pChars;
      }
    }
    if (best && (bestPChars >= 160 || bestScore >= 250)) return best;
    return body;
  }

  /**
   * Hybrid Mozilla Readability extractor: clones document without mutating live DOM,
   * stamps IDs on the clone in lockstep, lets Readability prune boilerplate, and maps
   * surviving elements back to the live DOM so live word-by-word highlighting stays exact.
   */
  function extractWithReadability() {
    try {
      if (!isProbablyReaderable(document, { minContentLength: 80, minScore: 15, visibilityChecker: (n) => !isHiddenEl(n) })) {
        return null;
      }
      const cloneDoc = document.cloneNode(true);
      if (!cloneDoc.body) return null;

      const host = document.querySelector(HOST_TAG);
      const idToLive = new Map();
      const toPrune = [];
      let nextId = 1;

      const rootPChars = Math.max(1, paragraphChars(document.body));
      const walkPair = (liveEl, cloneEl) => {
        const id = nextId++;
        idToLive.set(id, liveEl);
        cloneEl.setAttribute("data-timbre-rid", String(id));
        const lc = liveEl.children;
        const cc = cloneEl.children;
        const len = Math.min(lc.length, cc.length);
        for (let i = 0; i < len; i++) {
          const lChild = lc[i];
          const cChild = cc[i];
          const hardJunk =
            !PROTECTED_TAGS.has(lChild.tagName) &&
            HARD_BOILERPLATE_RE.test(elSig(lChild)) &&
            paragraphChars(lChild) < rootPChars * 0.35;
          if (lChild === host || SKIP_TAGS.has(lChild.tagName) || isHiddenEl(lChild) || hardJunk) {
            toPrune.push(cChild);
          } else {
            walkPair(lChild, cChild);
          }
        }
      };
      walkPair(document.body, cloneDoc.body);
      for (const n of toPrune) n.remove();

      const parsed = new Readability(cloneDoc, { keepClasses: true, charThreshold: 250 }).parse();
      if (!parsed || !parsed.content) return null;

      const parsedDoc = new DOMParser().parseFromString(parsed.content, "text/html");
      const kept = new Set();
      for (const el of parsedDoc.body.querySelectorAll("[data-timbre-rid]")) {
        const liveEl = idToLive.get(Number(el.getAttribute("data-timbre-rid")));
        if (liveEl) kept.add(liveEl);
      }
      if (!kept.size) return null;

      // Readability moves the article headline into `parsed.title` and removes the <h1> from `parsed.content`.
      // Re-attach the matching live visible <h1> so it's read and highlighted in document order.
      const hasH1 = [...kept].some((el) => el.tagName === "H1");
      if (!hasH1) {
        const norm = (s) => s.replace(/\s+/g, " ").trim().toLowerCase();
        const titleNorm = parsed.title ? norm(parsed.title) : "";
        const visibleH1s = [...document.body.querySelectorAll("h1")].filter(
          (h1) => h1 !== host && !isHiddenEl(h1) && !h1.closest("nav") && norm(h1.textContent || "").length >= 4,
        );
        let chosenH1 = null;
        if (titleNorm) {
          chosenH1 = visibleH1s.find((h1) => {
            const h1Norm = norm(h1.textContent || "");
            return h1Norm === titleNorm || titleNorm.startsWith(h1Norm) || h1Norm.startsWith(titleNorm);
          });
        }
        // Fallback when display <h1> differs from SEO <title> (e.g. Bloomberg Features):
        // pick the first non-logo/wordmark visible <h1> that precedes the first kept paragraph.
        if (!chosenH1 && visibleH1s.length) {
          const firstKeptP = [...kept].find((el) => el.tagName === "P") || [...kept].find((el) => el !== document.body && el.tagName !== "HTML");
          chosenH1 = visibleH1s.find((h1) => {
            const pSig = `${elSig(h1)} ${elSig(h1.parentElement || {})}`;
            if (/\b(wordmark|logo|brand|site-title|masthead|nav)\b/i.test(pSig)) return false;
            return !firstKeptP || Boolean(h1.compareDocumentPosition(firstKeptP) & Node.DOCUMENT_POSITION_FOLLOWING);
          });
        }
        if (chosenH1) {
          kept.add(chosenH1);
          for (const d of chosenH1.querySelectorAll("*")) kept.add(d);
        }
      }

      const ancestors = new Set([document.body]);
      for (const el of kept) {
        let p = el.parentElement;
        while (p && p !== document.documentElement) {
          if (ancestors.has(p)) break;
          ancestors.add(p);
          p = p.parentElement;
        }
      }

      const blocks = collectBlocks(document.body, { mode: "smart", allow: { kept, ancestors } });
      const chars = blocks.reduce((n, b) => n + b.text.length, 0);
      return chars >= 160 ? blocks : null;
    } catch (err) {
      console.warn("[Timbre] Readability hybrid fallback:", err);
      return null;
    }
  }

  function extractPage(mode) {
    mode = mode || settings.extraction || "smart";
    let blocks = [];
    if (mode === "smart") {
      const readBlocks = extractWithReadability();
      if (readBlocks) return readBlocks;
      const root = findMainRoot();
      blocks = collectBlocks(root, { mode: "smart" });
      const totalChars = (bs) => bs.reduce((n, b) => n + b.text.length, 0);
      if (root !== document.body && totalChars(blocks) < 120) blocks = collectBlocks(document.body, { mode: "smart" });
      if (totalChars(blocks) < 120) blocks = collectBlocks(document.body, { mode: "all" });
    } else {
      blocks = collectBlocks(document.body, { mode: "all" });
    }
    return blocks;
  }

  function extractSelection() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) return null;
    const blocks = [];
    for (let i = 0; i < sel.rangeCount; i++) {
      const range = sel.getRangeAt(i);
      let root = range.commonAncestorContainer;
      if (root.nodeType !== Node.ELEMENT_NODE) root = root.parentElement;
      blocks.push(...collectBlocks(root, { mode: "all", range }));
    }
    return blocks;
  }

  function buildDoc(blocks) {
    const chunks = [];
    const blockOfNode = new Map();
    blocks.forEach((b, bi) => {
      const tag = b.el?.tagName || "";
      const kind = /^H[1-6]$/.test(tag) ? "heading" : tag === "P" ? "paragraph" : "other";
      const list = chunkText(b.text);
      list.forEach((c, ci) => chunks.push({ blockIdx: bi, start: c.start, end: c.end, text: c.text, kind, isBlockEnd: ci === list.length - 1 }));
      let prev = null;
      for (const n of b.nodes) {
        if (n !== prev) {
          blockOfNode.set(n, bi);
          prev = n;
        }
      }
    });
    return { blocks, chunks, blockOfNode };
  }

  // =====================================================================
  // Highlighting & Respectful Auto-Scroll
  // =====================================================================
  const SCROLL_IDLE_MS = 1800;
  const SCROLL_HEARTBEAT_MS = 1500;
  const SCROLL_KEYS = new Set([" ", "PageDown", "PageUp", "ArrowDown", "ArrowUp", "Home", "End"]);

  let userScrolledAway = false;
  let lastAutoScrollAt = 0;
  let lastAutoScroller = null;
  let scrollNotifyActive = false;
  let scrollHeartbeatAt = 0;
  let scrollIdleTimer = 0;
  let externalReadingActive = false;
  let darkSurfaceCache = new WeakMap();
  let lastHighlightedChunkIdx = -1;
  let lastSavedChunkIdx = -1;

  function isReadingActiveAnywhere() {
    const st = lastPlayerState?.session?.status;
    return externalReadingActive || st === "playing" || st === "buffering";
  }

  function notifyScrollActivity(active) {
    const now = Date.now();
    if (active) {
      const shouldSend = !scrollNotifyActive || now - scrollHeartbeatAt >= SCROLL_HEARTBEAT_MS;
      scrollNotifyActive = true;
      if (shouldSend) {
        scrollHeartbeatAt = now;
        try {
          chrome.runtime.sendMessage({ target: "background", type: "cs:scrollActivity", active: true }).catch(() => {});
        } catch {}
      }
      return;
    }
    if (!scrollNotifyActive) return;
    scrollNotifyActive = false;
    scrollHeartbeatAt = 0;
    try {
      chrome.runtime.sendMessage({ target: "background", type: "cs:scrollActivity", active: false }).catch(() => {});
    } catch {}
    // Resume word highlighting cleanly once scrolling settles
    if (!userScrolledAway && wordSyncState && !wordSyncState.paused) {
      stepWordSync();
    }
  }

  function registerScrollActivity({ markAway = true } = {}) {
    if (markAway && lastPlayerState?.session && !userScrolledAway) {
      userScrolledAway = true;
      ui.setBackVisible(true);
    }
    if (isReadingActiveAnywhere()) {
      notifyScrollActivity(true);
      clearTimeout(scrollIdleTimer);
      scrollIdleTimer = setTimeout(() => notifyScrollActivity(false), SCROLL_IDLE_MS);
    }
  }

  function markUserScrolled(e) {
    if (!lastPlayerState?.session && !externalReadingActive) return;
    // Ignore tiny trackpad micro-jitter on wheel events; programmatic scrollBy never fires wheel/touchmove.
    if (e?.type === "wheel" && Math.abs(e.deltaY || 0) < 4 && Math.abs(e.deltaX || 0) < 4) return;
    registerScrollActivity({ markAway: true });
  }

  function onAnyScroll(e) {
    if (!lastPlayerState?.session && !externalReadingActive) return;
    // Ignore Timbre's own smooth auto-scroll animation window
    const isOwnScroller = e.target === document || e.target === window || e.target === lastAutoScroller;
    if (isOwnScroller && Date.now() - lastAutoScrollAt < 950) return;
    registerScrollActivity({ markAway: true });
  }

  function onScrollKey(e) {
    if (!lastPlayerState?.session && !externalReadingActive) return;
    if (e.altKey || e.ctrlKey || e.metaKey || !SCROLL_KEYS.has(e.key)) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t.tagName))) return;
    registerScrollActivity({ markAway: true });
  }

  window.addEventListener("wheel", markUserScrolled, { passive: true, signal });
  window.addEventListener("touchmove", markUserScrolled, { passive: true, signal });
  window.addEventListener("scroll", onAnyScroll, { capture: true, passive: true, signal });
  document.addEventListener("keydown", onScrollKey, { passive: true, signal });

  function isDarkSurface(el) {
    const start = el?.nodeType === Node.ELEMENT_NODE ? el : el?.parentElement;
    if (start && darkSurfaceCache.has(start)) return darkSurfaceCache.get(start);
    let dark = false;
    let n = start;
    let resolved = false;
    while (n) {
      const bg = getComputedStyle(n).backgroundColor;
      const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (m) {
        const alpha = m[4] === undefined ? 1 : parseFloat(m[4]);
        if (alpha > 0.15) {
          const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
          dark = lum < 128;
          resolved = true;
          break;
        }
      }
      n = n.parentElement;
    }
    // Transparent background: infer surface polarity from the text color itself (light text ⇒ dark canvas).
    if (!resolved && start) {
      const fg = getComputedStyle(start).color;
      const m = fg && fg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const fgLum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
        dark = fgLum > 140;
      }
    }
    if (start) darkSurfaceCache.set(start, dark);
    return dark;
  }

  function rangeForChunk(c) {
    const b = doc.blocks[c.blockIdx];
    const r = new Range();
    r.setStart(b.nodes[c.start], b.offs[c.start]);
    r.setEnd(b.nodes[c.end - 1], b.offs[c.end - 1] + 1);
    return r;
  }
  function rangeForBlock(b) {
    const r = new Range();
    r.setStart(b.nodes[0], b.offs[0]);
    r.setEnd(b.nodes[b.nodes.length - 1], b.offs[b.nodes.length - 1] + 1);
    return r;
  }

  let wordSyncTimer = 0;
  let wordSyncRaf = 0;
  let wordSyncState = null; // { chunkIdx, charOffset, elapsedMs, sentAt, words, dark, paused, lastWordIdx }

  function clearWordHighlight() {
    if (wordSyncTimer) {
      clearTimeout(wordSyncTimer);
      wordSyncTimer = 0;
    }
    if (wordSyncRaf) {
      cancelAnimationFrame(wordSyncRaf);
      wordSyncRaf = 0;
    }
    if (wordSyncState) wordSyncState.lastWordIdx = -1;
    try {
      CSS.highlights?.delete(HL_WORD);
      CSS.highlights?.delete(HL_WORD_DARK);
    } catch {}
  }

  function applyWordRange(chunkIdx, charOffset, w, dark) {
    if (!doc || !doc.chunks[chunkIdx] || typeof Highlight === "undefined" || !CSS.highlights) return;
    const c = doc.chunks[chunkIdx];
    const b = doc.blocks[c.blockIdx];
    if (!b || !b.nodes.length) return;
    const start = Math.max(c.start, Math.min(c.end - 1, c.start + charOffset + w.s));
    const end = Math.max(start + 1, Math.min(c.end, c.start + charOffset + w.e));
    if (start >= b.nodes.length || end - 1 >= b.nodes.length) return;
    try {
      const r = new Range();
      r.setStart(b.nodes[start], b.offs[start]);
      r.setEnd(b.nodes[end - 1], b.offs[end - 1] + 1);
      CSS.highlights.delete(dark ? HL_WORD : HL_WORD_DARK);
      CSS.highlights.set(dark ? HL_WORD_DARK : HL_WORD, new Highlight(r));
    } catch {}
  }

  function stepWordSync() {
    wordSyncTimer = 0;
    wordSyncRaf = 0;
    const st = wordSyncState;
    if (!st || !settings.highlight || settings.wordHighlight === false || !st.words.length) return;
    // Pause word-highlight DOM mutations while actively scrolling or scrolled away (zero paint invalidations)
    if (scrollNotifyActive || userScrolledAway) return;
    const tSec = (st.elapsedMs + (st.paused ? 0 : Date.now() - st.sentAt)) / 1000;
    let found = -1;
    for (let i = 0; i < st.words.length; i++) {
      const w = st.words[i];
      if (tSec >= w.t0 && tSec <= w.t1 + 0.04) {
        found = i;
        break;
      }
      if (tSec >= w.t0) found = i;
    }
    if (found >= 0 && found !== st.lastWordIdx) {
      st.lastWordIdx = found;
      applyWordRange(st.chunkIdx, st.charOffset, st.words[found], st.dark);
    }
    if (!st.paused) {
      const nextWord = st.words[found + 1];
      if (nextWord) {
        const delayMs = Math.max(16, Math.min(400, Math.round((nextWord.t0 - tSec) * 1000)));
        wordSyncTimer = setTimeout(() => {
          wordSyncTimer = 0;
          if (!scrollNotifyActive && !userScrolledAway) {
            wordSyncRaf = requestAnimationFrame(stepWordSync);
          }
        }, delayMs);
      }
    }
  }

  function syncWords(sessionState) {
    clearWordHighlight();
    const aw = sessionState?.activeWords;
    if (!doc || !settings.highlight || settings.wordHighlight === false || !aw?.words?.length) {
      wordSyncState = null;
      return;
    }
    const c = doc.chunks[aw.chunkIdx];
    const dark = c ? isDarkSurface(doc.blocks[c.blockIdx]?.el) : false;
    wordSyncState = {
      chunkIdx: aw.chunkIdx,
      charOffset: aw.charOffset || 0,
      elapsedMs: aw.elapsedMs || 0,
      sentAt: aw.sentAt || Date.now(),
      words: aw.words,
      dark,
      paused: sessionState.status !== "playing",
      lastWordIdx: -1,
    };
    stepWordSync();
  }

  function clearHighlight() {
    clearWordHighlight();
    wordSyncState = null;
    lastHighlightedChunkIdx = -1;
    try {
      CSS.highlights?.delete(HL_CURRENT);
      CSS.highlights?.delete(HL_BLOCK);
      CSS.highlights?.delete(HL_CURRENT_DARK);
      CSS.highlights?.delete(HL_BLOCK_DARK);
    } catch {}
  }

  function scrollableAncestor(el) {
    let n = el;
    while (n && n !== document.body && n !== document.documentElement) {
      const s = cs(n);
      if (/(auto|scroll)/.test(s.overflowY) && n.scrollHeight > n.clientHeight + 4) return n;
      n = n.parentElement;
    }
    return null;
  }

  function scrollToRange(r, force = false) {
    if (!force && userScrolledAway) return;
    const rect = r.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const startEl = r.startContainer.nodeType === Node.ELEMENT_NODE ? r.startContainer : r.startContainer.parentElement;
    const scroller = startEl && scrollableAncestor(startEl);
    if (scroller) {
      const sr = scroller.getBoundingClientRect();
      if (force || rect.top < sr.top + 40 || rect.bottom > sr.bottom - 40) {
        lastAutoScrollAt = Date.now();
        lastAutoScroller = scroller;
        scroller.scrollBy({ top: rect.top - sr.top - scroller.clientHeight * 0.35, behavior: "smooth" });
      }
      return;
    }
    if (force || rect.top < 70 || rect.bottom > window.innerHeight - 70) {
      lastAutoScrollAt = Date.now();
      lastAutoScroller = window;
      window.scrollBy({ top: rect.top - window.innerHeight * 0.35, behavior: "smooth" });
    }
  }

  function highlightChunk(idx, forceScroll = false) {
    if (!doc || !doc.chunks[idx]) return clearHighlight();
    if (!forceScroll && idx === lastHighlightedChunkIdx) return;
    const c = doc.chunks[idx];
    let r;
    try {
      r = rangeForChunk(c);
    } catch {
      return clearHighlight(); // DOM changed underneath us
    }
    if (settings.highlight && typeof Highlight !== "undefined" && CSS.highlights) {
      try {
        const dark = isDarkSurface(doc.blocks[c.blockIdx]?.el);
        clearHighlight();
        lastHighlightedChunkIdx = idx;
        CSS.highlights.set(dark ? HL_CURRENT_DARK : HL_CURRENT, new Highlight(r));
        CSS.highlights.set(dark ? HL_BLOCK_DARK : HL_BLOCK, new Highlight(rangeForBlock(doc.blocks[c.blockIdx])));
      } catch {}
    } else {
      clearHighlight();
      lastHighlightedChunkIdx = idx;
    }
    if (settings.autoScroll || forceScroll) scrollToRange(r, forceScroll);
  }

  // =====================================================================
  // Per-URL resume storage & session start helpers
  // =====================================================================
  const RESUME_KEY = "resumePositions";
  const pageKey = () => `${location.origin}${location.pathname}`;

  async function getSavedPosition() {
    try {
      const data = await chrome.storage.local.get(RESUME_KEY);
      return data[RESUME_KEY]?.[pageKey()] || null;
    } catch {
      return null;
    }
  }
  async function savePosition(index, total) {
    try {
      const data = await chrome.storage.local.get(RESUME_KEY);
      const map = data[RESUME_KEY] || {};
      const key = pageKey();
      if (index == null || index < 2 || index >= total - 1) {
        if (key in map) {
          delete map[key];
          await chrome.storage.local.set({ [RESUME_KEY]: map });
        }
        return;
      }
      map[key] = { index, total, ts: Date.now() };
      const keys = Object.keys(map);
      if (keys.length > 30) {
        keys.sort((a, b) => (map[a].ts || 0) - (map[b].ts || 0));
        for (const k of keys.slice(0, keys.length - 30)) delete map[k];
      }
      await chrome.storage.local.set({ [RESUME_KEY]: map });
    } catch {}
  }

  async function startSession(blocks, startIndex = 0, { offerResume = false } = {}) {
    stopPicker();
    const d = buildDoc(blocks);
    if (!d.chunks.length) {
      toast("No readable text found.");
      return { ok: false, error: "No readable text found" };
    }
    doc = d;
    darkSurfaceCache = new WeakMap();
    lastHighlightedChunkIdx = -1;
    lastSavedChunkIdx = -1;
    userScrolledAway = false;
    ui.show();
    ui.setBackVisible(false);
    ui.setResumePrompt(null);
    ui.setStatus("Starting…");
    if (offerResume && startIndex === 0) {
      getSavedPosition().then((saved) => {
        if (saved && saved.index >= 2 && saved.index < d.chunks.length - 1) {
          ui.setResumePrompt({ index: saved.index, total: d.chunks.length });
        }
      });
    }
    try {
      const res = await chrome.runtime.sendMessage({
        target: "background",
        type: "cs:play",
        chunks: d.chunks.map((c) => ({ text: c.text, kind: c.kind, isBlockEnd: c.isBlockEnd })),
        startIndex,
        title: document.title,
      });
      if (!res?.ok) throw new Error(res?.error || "Could not start");
      return { ok: true, chunks: d.chunks.length };
    } catch (e) {
      toast(`Could not start reading: ${e.message}`);
      return { ok: false, error: e.message };
    }
  }

  function readPage(mode) {
    if (!document.body) {
      toast("Nothing to read on this page.");
      return { ok: false, error: "No document body" };
    }
    const lang = (document.documentElement.lang || "").toLowerCase();
    if (lang && !lang.startsWith("en")) toast("Heads-up: this page isn't in English — Timbre's voices are English-only, so pronunciation may be off.", 4500);
    return startSession(extractPage(mode), 0, { offerResume: true });
  }

  function readSelection() {
    const blocks = extractSelection();
    if (!blocks) {
      toast("Select some text first.");
      return { ok: false, error: "No selection" };
    }
    return startSession(blocks, 0);
  }

  function readFromHere() {
    let blocks = extractPage(settings.extraction);
    let d = buildDoc(blocks);
    const { x, y, target } = lastContext;
    let idx = locateChunk(d, x, y, target);
    if (idx < 0 && settings.extraction === "smart") {
      // The clicked element may be outside the detected main content → fall back to everything.
      blocks = extractPage("all");
      d = buildDoc(blocks);
      idx = locateChunk(d, x, y, target);
    }
    return startSession(blocks, Math.max(0, idx));
  }

  function locateChunk(d, x, y, target) {
    // 1. Precise: caret position under the pointer.
    try {
      const caret = document.caretRangeFromPoint(x, y);
      if (caret) {
        const node = caret.startContainer;
        const bi = d.blockOfNode.get(node);
        if (bi != null) {
          const b = d.blocks[bi];
          let charIdx = -1;
          for (let i = 0; i < b.nodes.length; i++) {
            if (b.nodes[i] === node && b.offs[i] >= caret.startOffset) {
              charIdx = i;
              break;
            }
          }
          if (charIdx < 0) charIdx = b.nodes.lastIndexOf(node);
          const ci = d.chunks.findIndex((c) => c.blockIdx === bi && c.start <= charIdx && charIdx < c.end);
          if (ci >= 0) return ci;
          return d.chunks.findIndex((c) => c.blockIdx === bi);
        }
      }
    } catch {}
    // 2. Fallback: first block at/after the clicked element.
    if (target && target.nodeType === Node.ELEMENT_NODE) {
      for (let bi = 0; bi < d.blocks.length; bi++) {
        const el = d.blocks[bi].el;
        if (el === target || target.contains(el) || el.contains(target)) return d.chunks.findIndex((c) => c.blockIdx === bi);
        if (target.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) return d.chunks.findIndex((c) => c.blockIdx === bi);
      }
    }
    return -1;
  }

  function control(action, extra = {}) {
    return chrome.runtime.sendMessage({ target: "background", type: "cs:control", action, ...extra }).catch(() => {});
  }

  // =====================================================================
  // Element picker
  // =====================================================================
  let picker = null;
  function startPicker({ seedFromContextMenu = false } = {}) {
    if (picker) return;
    const overlay = document.createElement("div");
    overlay.className = "timbre-pick-overlay";
    const label = document.createElement("div");
    label.className = "timbre-pick-label";
    document.documentElement.append(overlay, label);
    document.documentElement.classList.add("timbre-picking");
    ui.hide();

    const st = { candidate: null, stack: [], locked: false, lockPoint: null, mouse: { x: 0, y: 0 } };

    const describe = (el) => {
      const tag = el.tagName.toLowerCase();
      const id = el.id ? `#${el.id}` : "";
      const cls = el.classList.length ? `.${[...el.classList].slice(0, 2).join(".")}` : "";
      const words = (el.innerText || "").split(/\s+/).filter(Boolean).length;
      return `<${tag}${id}${cls}>  ·  ${words} word${words === 1 ? "" : "s"}   —   click to read · ↑ expand · ↓ shrink · Esc cancel`;
    };
    const update = () => {
      const el = st.candidate;
      if (!el) return;
      const r = el.getBoundingClientRect();
      overlay.style.left = `${r.left}px`;
      overlay.style.top = `${r.top}px`;
      overlay.style.width = `${r.width}px`;
      overlay.style.height = `${r.height}px`;
      label.textContent = describe(el);
      const lt = r.top > 42 ? r.top - 36 : Math.min(window.innerHeight - 32, r.bottom + 8);
      label.style.top = `${lt}px`;
      label.style.left = `${Math.max(6, Math.min(r.left, window.innerWidth - label.offsetWidth - 6))}px`;
    };
    const ownEl = (el) => !el || el === overlay || el === label || el.tagName === HOST_TAG.toUpperCase() || el.closest?.(HOST_TAG);

    const onMove = (e) => {
      st.mouse = { x: e.clientX, y: e.clientY };
      if (st.locked) {
        const d = Math.hypot(e.clientX - st.lockPoint.x, e.clientY - st.lockPoint.y);
        if (d < 14) return;
        st.locked = false;
        st.stack = [];
      }
      const el = document.elementFromPoint(e.clientX, e.clientY);
      if (ownEl(el) || el === document.documentElement || el === document.body) return;
      if (el !== st.candidate) {
        st.candidate = el;
        update();
      }
    };
    const swallow = (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    const onClick = (e) => {
      swallow(e);
      if (e.button !== 0) return;
      pick();
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        swallow(e);
        stopPicker();
        if (lastPlayerState?.session) ui.render(lastPlayerState);
        toast("Picking cancelled.");
      } else if (e.key === "ArrowUp") {
        swallow(e);
        const p = st.candidate?.parentElement;
        if (p && p !== document.documentElement) {
          st.stack.push(st.candidate);
          st.candidate = p;
          st.locked = true;
          st.lockPoint = { ...st.mouse };
          update();
        }
      } else if (e.key === "ArrowDown") {
        swallow(e);
        if (st.stack.length) {
          st.candidate = st.stack.pop();
          st.locked = true;
          st.lockPoint = { ...st.mouse };
          update();
        }
      } else if (e.key === "Enter") {
        swallow(e);
        pick();
      }
    };
    const onScroll = () => update();

    const pick = () => {
      const el = st.candidate;
      stopPicker();
      if (!el) return;
      const blocks = collectBlocks(el, { mode: "all" });
      if (!blocks.length) {
        toast("That element has no readable text.");
        return;
      }
      startSession(blocks, 0);
    };

    document.addEventListener("mousemove", onMove, true);
    document.addEventListener("click", onClick, true);
    for (const t of ["mousedown", "mouseup", "pointerdown", "pointerup", "auxclick", "dblclick"]) document.addEventListener(t, swallow, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);

    picker = {
      stop() {
        document.removeEventListener("mousemove", onMove, true);
        document.removeEventListener("click", onClick, true);
        for (const t of ["mousedown", "mouseup", "pointerdown", "pointerup", "auxclick", "dblclick"]) document.removeEventListener(t, swallow, true);
        document.removeEventListener("keydown", onKey, true);
        window.removeEventListener("scroll", onScroll, true);
        window.removeEventListener("resize", onScroll);
        overlay.remove();
        label.remove();
        document.documentElement.classList.remove("timbre-picking");
      },
    };
    // When started from the context menu, seed with the element that was right-clicked.
    const seed = seedFromContextMenu && lastContext.target ? document.elementFromPoint(lastContext.x, lastContext.y) : null;
    if (seed && !ownEl(seed) && seed !== document.body && seed !== document.documentElement) {
      st.candidate = seed;
      update();
    }
    label.textContent = st.candidate ? describe(st.candidate) : "Hover over an element and click to read it · Esc to cancel";
    label.style.top = st.candidate ? label.style.top : "12px";
    label.style.left = st.candidate ? label.style.left : "12px";
  }
  function stopPicker() {
    picker?.stop();
    picker = null;
  }

  // =====================================================================
  // Mini player (shadow DOM)
  // =====================================================================
  const ui = (() => {
    let host = null;
    let root = null;
    let els = null;
    let toastTimer = null;
    let hideTimer = null;
    let collapsed = false;

    const ICONS = {
      prev: '<svg viewBox="0 0 24 24"><path d="M6 6h2v12H6zm3.5 6 8.5 6V6z"/></svg>',
      next: '<svg viewBox="0 0 24 24"><path d="M16 6h2v12h-2zM6 18l8.5-6L6 6z"/></svg>',
      play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
      pause: '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>',
      stop: '<svg viewBox="0 0 24 24"><path d="M6 6h12v12H6z"/></svg>',
      pick: '<svg viewBox="0 0 24 24"><path d="M3 3h8v2H5v6H3zm10 0h8v8h-2V5h-6zM3 13h2v6h6v2H3zm11 1 7 3-3 1-1 3z"/></svg>',
      collapse: '<svg viewBox="0 0 24 24"><path d="M7.4 9.3 12 13.9l4.6-4.6 1.4 1.4-6 6-6-6z"/></svg>',
      expand: '<svg viewBox="0 0 24 24"><path d="M7.4 14.7 12 10.1l4.6 4.6 1.4-1.4-6-6-6 6z"/></svg>',
      close: '<svg viewBox="0 0 24 24"><path d="M18.3 5.7 12 12l6.3 6.3-1.4 1.4L10.6 13.4 4.3 19.7 2.9 18.3 9.2 12 2.9 5.7l1.4-1.4 6.3 6.3 6.3-6.3z"/></svg>',
    };

    const CSS_TEXT = `
      :host { all: initial; color-scheme: dark; }
      *, *::before, *::after { box-sizing: border-box; }
      [hidden] { display: none !important; }
      .kr {
        position: fixed; right: 20px; bottom: 20px; width: 344px; max-width: calc(100vw - 24px); z-index: 2147483646;
        font: 400 13px/1.45 "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
        color: #f3f4f6;
        background: rgba(15, 17, 21, 0.96);
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 14px;
        box-shadow: 0 18px 48px rgba(0, 0, 0, 0.48), 0 2px 10px rgba(0, 0, 0, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.1);
        padding: 11px 13px 12px;
        display: none; user-select: none; color-scheme: dark;
        contain: layout style paint; transform: translateZ(0);
      }
      .kr[data-visible="1"] { display: block; }
      .kr[data-collapsed="1"] {
        width: auto; min-width: 248px; max-width: min(320px, calc(100vw - 24px));
        padding: 6px 8px; border-radius: 999px;
      }
      .kr[data-collapsed="1"] .kr-expanded { display: none; }
      .kr-compact { display: none; align-items: center; gap: 8px; cursor: grab; }
      .kr-compact:active { cursor: grabbing; }
      .kr[data-collapsed="1"] .kr-compact { display: flex; }

      .kr-top { display: flex; align-items: center; gap: 6px; cursor: grab; margin-bottom: 8px; }
      .kr-top:active { cursor: grabbing; }
      .kr-badge {
        display: inline-flex; align-items: center; gap: 6px;
        font-weight: 700; font-size: 12px; letter-spacing: 0.01em; color: #f3f4f6;
        flex-shrink: 0;
      }
      .kr-dot {
        width: 7px; height: 7px; border-radius: 50%; background: #ef5a38;
        box-shadow: 0 0 0 2px rgba(239, 90, 56, 0.22);
      }
      .kr-status {
        flex: 1; color: #989fa9; font-size: 12px; font-weight: 500;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        font-variant-numeric: tabular-nums;
      }
      .kr-text {
        color: #f3f4f6; font-size: 13px; line-height: 1.48;
        overflow: hidden; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical;
        margin: 0 0 8px; padding-bottom: 1px; min-height: 1.48em;
      }

      .kr-pills { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
      .kr-pills:not(:has(> :not([hidden]))) { display: none; }
      .kr-pill {
        width: auto; height: auto; padding: 4px 10px; border-radius: 999px;
        font-size: 12px; font-weight: 600; line-height: 1.3;
        background: rgba(239, 90, 56, 0.16); color: #ff9c85;
        border: 1px solid rgba(239, 90, 56, 0.34);
      }
      .kr-pill:hover { background: rgba(239, 90, 56, 0.26); color: #ffffff; border-color: rgba(239, 90, 56, 0.5); }

      .kr-resume-pill {
        display: inline-flex; align-items: center; max-width: 100%;
        border-radius: 999px; overflow: hidden;
        background: rgba(255, 255, 255, 0.06);
        border: 1px solid rgba(239, 90, 56, 0.36);
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06);
      }
      .kr-resume-go {
        width: auto; height: auto; padding: 4px 9px 4px 10px; border-radius: 0;
        background: rgba(239, 90, 56, 0.14); color: #ffd4ca;
        font-size: 12px; font-weight: 600; line-height: 1.3;
        font-variant-numeric: tabular-nums;
      }
      .kr-resume-go:hover { background: rgba(239, 90, 56, 0.28); color: #ffffff; }
      .kr-resume-dismiss {
        width: auto; height: auto; padding: 4px 9px; border-radius: 0;
        background: transparent; color: #989fa9;
        border-left: 1px solid rgba(255, 255, 255, 0.1);
        font-size: 11.5px; font-weight: 500; line-height: 1.3;
      }
      .kr-resume-dismiss:hover { background: rgba(255, 255, 255, 0.08); color: #f3f4f6; }

      .kr-bar { padding: 6px 0; margin: 0 0 6px; cursor: pointer; }
      .kr-bar-track { height: 3px; background: rgba(255, 255, 255, 0.12); border-radius: 999px; overflow: hidden; transition: height 140ms cubic-bezier(0.22, 1, 0.36, 1); }
      .kr-bar:hover .kr-bar-track { height: 4px; }
      .kr-fill { height: 100%; width: 0; background: #ef5a38; border-radius: 999px; transition: width 180ms cubic-bezier(0.22, 1, 0.36, 1); }

      .kr-bar-compact { flex: 1; min-width: 56px; padding: 8px 0; cursor: pointer; }
      .kr-bar-compact .kr-bar-track { height: 3px; }
      .kr-count {
        font-size: 12px; font-weight: 600; color: #c5c9d2;
        font-variant-numeric: tabular-nums; white-space: nowrap;
        padding: 0 2px;
      }

      .kr-controls { display: flex; align-items: center; gap: 6px; }
      button {
        appearance: none; border: 0; font-family: inherit;
        background: rgba(255, 255, 255, 0.07); color: #f3f4f6;
        width: 34px; height: 34px; border-radius: 10px;
        display: inline-flex; align-items: center; justify-content: center;
        cursor: pointer; padding: 0;
        transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms cubic-bezier(0.22, 1, 0.36, 1), border-color 150ms cubic-bezier(0.22, 1, 0.36, 1), transform 120ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      button:hover { background: rgba(255, 255, 255, 0.14); }
      button:active { transform: scale(0.96); }
      button:focus-visible { outline: 2px solid #ef5a38; outline-offset: 2px; }
      button.primary {
        background: #ef5a38; color: #ffffff; width: 42px;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 2px 8px rgba(239, 90, 56, 0.32);
      }
      button.primary:hover { background: #f57052; }
      button.compact-toggle { width: 28px; height: 28px; border-radius: 999px; flex-shrink: 0; }
      button.compact-toggle svg { width: 15px; height: 15px; }
      button.icon { background: transparent; color: #989fa9; width: 26px; height: 26px; border-radius: 8px; }
      button.icon:hover { background: rgba(255, 255, 255, 0.1); color: #f3f4f6; }
      button.icon svg { width: 16px; height: 16px; }
      svg { width: 17px; height: 17px; fill: currentColor; }

      .kr-speed-wrap { position: relative; }
      .kr-speed-btn {
        width: auto; min-width: 62px; padding: 0 10px; gap: 4px;
        font-variant-numeric: tabular-nums; font-weight: 600; font-size: 12.5px;
        border: 1px solid rgba(255, 255, 255, 0.08);
      }
      .kr-speed-btn svg { width: 14px; height: 14px; color: #989fa9; }
      .kr-speed-menu {
        position: absolute; right: 0; bottom: calc(100% + 6px); min-width: 84px; padding: 4px;
        background: rgba(15, 17, 21, 0.98);
        border: 1px solid rgba(255, 255, 255, 0.12); border-radius: 10px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55); display: flex; flex-direction: column; gap: 2px; z-index: 10;
      }
      .kr-speed-opt {
        width: 100%; height: 28px; padding: 0 10px; border-radius: 7px; background: transparent; color: #c5c9d2;
        justify-content: space-between; font-size: 12.5px; font-variant-numeric: tabular-nums; font-weight: 500;
      }
      .kr-speed-opt:hover { background: rgba(255, 255, 255, 0.09); color: #ffffff; }
      .kr-speed-opt[aria-selected="true"] { background: #ef5a38; color: #ffffff; font-weight: 600; }
      .kr-spacer { flex: 1; }

      .kr-toast {
        position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%); z-index: 2147483647;
        background: rgba(15, 17, 21, 0.96);
        color: #f3f4f6;
        padding: 10px 16px; border-radius: 10px;
        font: 500 13px/1.4 "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.08);
        border: 1px solid rgba(255, 255, 255, 0.11);
        display: none; max-width: 80vw;
      }
      .kr-toast[data-visible="1"] { display: block; }

      @media (prefers-reduced-motion: reduce) {
        *, *::before, *::after { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; }
      }
    `;

    function ensure() {
      if (host && host.isConnected) return;
      // Remove any orphaned player hosts left by a previous extension lifecycle
      document.querySelectorAll(HOST_TAG).forEach((n) => n.remove());
      host = document.createElement(HOST_TAG);
      host.style.cssText = "all:initial;position:fixed;z-index:2147483646;";
      root = host.attachShadow({ mode: "closed" });
      const style = document.createElement("style");
      style.textContent = CSS_TEXT;
      const wrap = document.createElement("div");
      wrap.className = "kr";
      if (collapsed) wrap.dataset.collapsed = "1";
      wrap.innerHTML = `
        <div class="kr-expanded">
          <div class="kr-top" part="drag">
            <span class="kr-badge"><span class="kr-dot" aria-hidden="true"></span>Timbre</span>
            <span class="kr-status">Ready</span>
            <button class="icon" data-act="pick" title="Pick an element to read" aria-label="Pick an element to read">${ICONS.pick}</button>
            <button class="icon" data-act="collapse" title="Minimize player" aria-label="Minimize player">${ICONS.collapse}</button>
            <button class="icon" data-act="close" title="Stop and close" aria-label="Stop and close">${ICONS.close}</button>
          </div>
          <div class="kr-text"></div>
          <div class="kr-pills">
            <button class="kr-pill" data-act="back" hidden>↑ Back to reading</button>
            <div class="kr-resume-pill" hidden>
              <button class="kr-resume-go" data-act="resume-pos"></button>
              <button class="kr-resume-dismiss" data-act="resume-dismiss" title="Dismiss" aria-label="Dismiss resume prompt">Dismiss</button>
            </div>
          </div>
          <div class="kr-bar" title="Click to jump"><div class="kr-bar-track"><div class="kr-fill"></div></div></div>
          <div class="kr-controls">
            <button data-act="prev" title="Previous sentence (Alt+Shift+←)" aria-label="Previous sentence">${ICONS.prev}</button>
            <button class="primary" data-act="toggle" title="Play / pause" aria-label="Play or pause">${ICONS.pause}</button>
            <button data-act="next" title="Next sentence (Alt+Shift+→)" aria-label="Next sentence">${ICONS.next}</button>
            <button data-act="stop" title="Stop" aria-label="Stop">${ICONS.stop}</button>
            <span class="kr-spacer"></span>
            <div class="kr-speed-wrap">
              <button class="kr-speed-btn" data-act="speed-toggle" aria-haspopup="listbox" aria-expanded="false" title="Playback speed">
                <span class="kr-speed-label">1×</span>
                <svg viewBox="0 0 24 24"><path d="M7 10l5 5 5-5z"/></svg>
              </button>
              <div class="kr-speed-menu" role="listbox" hidden>
                ${[0.7, 0.85, 1, 1.15, 1.3, 1.5, 1.75, 2].map((s) => `<button class="kr-speed-opt" role="option" data-speed="${s}" aria-selected="false">${s}×</button>`).join("")}
              </div>
            </div>
          </div>
        </div>
        <div class="kr-compact" part="drag-compact">
          <button class="primary compact-toggle" data-act="toggle" title="Play / pause" aria-label="Play or pause">${ICONS.pause}</button>
          <div class="kr-bar-compact" title="Click to jump"><div class="kr-bar-track"><div class="kr-fill"></div></div></div>
          <span class="kr-count">–</span>
          <button class="icon" data-act="collapse" title="Expand player" aria-label="Expand player">${ICONS.expand}</button>
          <button class="icon" data-act="stop" title="Stop" aria-label="Stop">${ICONS.stop}</button>
        </div>`;
      const toastEl = document.createElement("div");
      toastEl.className = "kr-toast";
      root.append(style, wrap, toastEl);
      document.documentElement.appendChild(host);
      els = {
        wrap,
        status: wrap.querySelector(".kr-status"),
        text: wrap.querySelector(".kr-text"),
        fill: wrap.querySelector(".kr-bar .kr-fill"),
        bar: wrap.querySelector(".kr-bar"),
        toggle: wrap.querySelector('.kr-expanded [data-act="toggle"]'),
        compactToggle: wrap.querySelector('.kr-compact [data-act="toggle"]'),
        compactBar: wrap.querySelector(".kr-bar-compact"),
        compactFill: wrap.querySelector(".kr-bar-compact .kr-fill"),
        compactCount: wrap.querySelector(".kr-count"),
        speedBtn: wrap.querySelector('[data-act="speed-toggle"]'),
        speedLabel: wrap.querySelector(".kr-speed-label"),
        speedMenu: wrap.querySelector(".kr-speed-menu"),
        backBtn: wrap.querySelector('[data-act="back"]'),
        resumeWrap: wrap.querySelector(".kr-resume-pill"),
        resumeBtn: wrap.querySelector('[data-act="resume-pos"]'),
        toast: toastEl,
      };
      setSpeedOption(settings.speed);

      const closeSpeedMenu = () => {
        if (!els?.speedMenu || els.speedMenu.hidden) return;
        els.speedMenu.hidden = true;
        els.speedBtn.setAttribute("aria-expanded", "false");
      };

      const clampIntoViewport = () => {
        if (!wrap.style.left || wrap.style.left === "auto") return;
        const r = wrap.getBoundingClientRect();
        const x = Math.max(4, Math.min(window.innerWidth - r.width - 4, r.left));
        const y = Math.max(4, Math.min(window.innerHeight - r.height - 4, r.top));
        wrap.style.left = `${x}px`;
        wrap.style.top = `${y}px`;
      };

      wrap.addEventListener("click", (e) => {
        const opt = e.target.closest("button.kr-speed-opt");
        if (opt) {
          const val = Number(opt.dataset.speed);
          setSpeedOption(val);
          closeSpeedMenu();
          saveSettings({ speed: val });
          return;
        }
        const btn = e.target.closest("button[data-act]");
        if (!btn) {
          closeSpeedMenu();
          return;
        }
        const act = btn.dataset.act;
        if (act === "speed-toggle") {
          const open = els.speedMenu.hidden;
          els.speedMenu.hidden = !open;
          els.speedBtn.setAttribute("aria-expanded", String(open));
          return;
        }
        closeSpeedMenu();
        if (act === "collapse") {
          collapsed = !collapsed;
          wrap.dataset.collapsed = collapsed ? "1" : "0";
          requestAnimationFrame(clampIntoViewport);
        } else if (act === "pick") startPicker();
        else if (act === "close") {
          control("stop");
          ui.hide();
        } else if (act === "back") {
          clearTimeout(scrollIdleTimer);
          userScrolledAway = false;
          notifyScrollActivity(false);
          ui.setBackVisible(false);
          if (lastPlayerState?.session && doc) {
            highlightChunk(lastPlayerState.session.index, true);
            if (wordSyncState && !wordSyncState.paused) stepWordSync();
          }
        } else if (act === "resume-pos") {
          const targetIdx = Number(btn.dataset.index);
          ui.setResumePrompt(null);
          if (Number.isFinite(targetIdx)) {
            clearTimeout(scrollIdleTimer);
            userScrolledAway = false;
            notifyScrollActivity(false);
            control("seekTo", { index: targetIdx });
          }
        } else if (act === "resume-dismiss") {
          ui.setResumePrompt(null);
        } else {
          if (act === "next" || act === "prev") {
            clearTimeout(scrollIdleTimer);
            userScrolledAway = false;
            notifyScrollActivity(false);
            ui.setBackVisible(false);
          }
          control(act);
        }
      });
      document.addEventListener("pointerdown", (e) => {
        if (host && e.target !== host && !e.composedPath().includes(host)) closeSpeedMenu();
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") closeSpeedMenu();
      });

      const onSeekBarClick = (barEl) => (e) => {
        const s = lastPlayerState?.session;
        if (!s) return;
        const r = barEl.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(0.9999, (e.clientX - r.left) / Math.max(1, r.width)));
        const idx = Math.floor(ratio * s.total);
        control("seekTo", { index: idx });
      };
      els.bar.addEventListener("click", onSeekBarClick(els.bar));
      els.compactBar.addEventListener("click", onSeekBarClick(els.compactBar));

      // Dragging (supports both expanded header and collapsed pill).
      const attachDrag = (handle) => {
        let drag = null;
        handle.addEventListener("pointerdown", (e) => {
          if (e.target.closest("button, .kr-bar-compact")) return;
          const r = wrap.getBoundingClientRect();
          drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
          handle.setPointerCapture(e.pointerId);
        });
        handle.addEventListener("pointermove", (e) => {
          if (!drag) return;
          const x = Math.max(4, Math.min(window.innerWidth - wrap.offsetWidth - 4, e.clientX - drag.dx));
          const y = Math.max(4, Math.min(window.innerHeight - wrap.offsetHeight - 4, e.clientY - drag.dy));
          wrap.style.left = `${x}px`;
          wrap.style.top = `${y}px`;
          wrap.style.right = "auto";
          wrap.style.bottom = "auto";
        });
        handle.addEventListener("pointerup", () => (drag = null));
      };
      attachDrag(wrap.querySelector(".kr-top"));
      attachDrag(wrap.querySelector(".kr-compact"));
    }

    /** Update the active speed label & menu highlight (adding a custom entry if set via slider). */
    function setSpeedOption(speed) {
      const num = Number(speed);
      const label = `${Number(num.toFixed(2))}×`;
      if (els.speedLabel) els.speedLabel.textContent = label;
      if (!els.speedMenu) return;
      let matched = false;
      for (const opt of els.speedMenu.querySelectorAll(".kr-speed-opt")) {
        const isMatch = Math.abs(Number(opt.dataset.speed) - num) < 0.001;
        opt.setAttribute("aria-selected", String(isMatch));
        if (isMatch) matched = true;
      }
      if (!matched) {
        const opt = document.createElement("button");
        opt.className = "kr-speed-opt";
        opt.setAttribute("role", "option");
        opt.dataset.speed = String(num);
        opt.setAttribute("aria-selected", "true");
        opt.textContent = label;
        const existing = [...els.speedMenu.querySelectorAll(".kr-speed-opt")];
        const before = existing.find((o) => Number(o.dataset.speed) > num);
        els.speedMenu.insertBefore(opt, before || null);
      }
    }

    return {
      show() {
        if (!settings.miniPlayer) return;
        ensure();
        clearTimeout(hideTimer);
        els.wrap.dataset.visible = "1";
      },
      hide() {
        if (els) els.wrap.dataset.visible = "0";
      },
      hideSoon(ms) {
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => this.hide(), ms);
      },
      setStatus(t) {
        if (!els) return;
        els.status.textContent = t;
        if (t === "Finished" && els.compactCount) els.compactCount.textContent = "Done";
      },
      setBackVisible(show) {
        if (els?.backBtn) els.backBtn.hidden = !show;
      },
      setResumePrompt(info) {
        if (!els?.resumeWrap || !els?.resumeBtn) return;
        if (!info) {
          els.resumeWrap.hidden = true;
          return;
        }
        els.resumeBtn.dataset.index = String(info.index);
        els.resumeBtn.textContent = `Continue reading from sentence ${info.index + 1}`;
        els.resumeWrap.hidden = false;
      },
      render(state) {
        if (!settings.miniPlayer) return;
        const s = state.session;
        if (!s) return;
        ensure();
        if (els.wrap.dataset.visible !== "1") els.wrap.dataset.visible = "1";
        const m = state.model;
        let status;
        if (m.status === "loading") status = `Downloading model… ${m.progress?.estimated ? `about ${m.progress.pct}%` : `${m.progress?.pct || 0}%`} (${fmtMB(m.progress?.loaded || 0)})`;
        else if (m.status === "error") status = `Model error: ${m.error}`;
        else if (s.status === "buffering" && s.preparing) status = `Preparing audio ${Math.min(s.preparing.ready + 1, s.preparing.target)} / ${s.preparing.target}…`;
        else if (s.status === "buffering") status = `Synthesizing ${s.index + 1} / ${s.total}…`;
        else if (s.status === "paused") status = `Paused · ${s.index + 1} / ${s.total}`;
        else if (s.status === "ended") status = "Finished";
        else status = `Reading ${s.index + 1} / ${s.total}${m.device ? ` · ${m.device.toUpperCase()}` : ""}`;
        if (els._lastStatus !== status) {
          els._lastStatus = status;
          els.status.textContent = status;
        }
        const txt = s.text || "";
        if (els._lastText !== txt) {
          els._lastText = txt;
          els.text.textContent = txt;
        }
        const pct = `${((s.index + (s.status === "ended" ? 1 : 0)) / Math.max(1, s.total)) * 100}%`;
        if (els._lastPct !== pct) {
          els._lastPct = pct;
          els.fill.style.width = pct;
          if (els.compactFill) els.compactFill.style.width = pct;
        }
        const compactTxt =
          m.status === "loading" ? `${m.progress?.pct || 0}%` : s.status === "ended" ? "Done" : `${s.index + 1}/${s.total}`;
        if (els.compactCount && els._lastCompact !== compactTxt) {
          els._lastCompact = compactTxt;
          els.compactCount.textContent = compactTxt;
        }
        const isPaused = s.status === "paused";
        if (els._lastPaused !== isPaused) {
          els._lastPaused = isPaused;
          const toggleIcon = isPaused ? ICONS.play : ICONS.pause;
          const toggleTitle = isPaused ? "Play" : "Pause";
          els.toggle.innerHTML = toggleIcon;
          els.toggle.title = toggleTitle;
          if (els.compactToggle) {
            els.compactToggle.innerHTML = toggleIcon;
            els.compactToggle.title = toggleTitle;
          }
        }
        if (state.settings?.speed != null && els._lastSpeed !== state.settings.speed) {
          els._lastSpeed = state.settings.speed;
          setSpeedOption(state.settings.speed);
        }
      },
      toast(msg, ms = 2600) {
        ensure();
        els.toast.textContent = msg;
        els.toast.dataset.visible = "1";
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => (els.toast.dataset.visible = "0"), ms);
      },
    };
  })();

  function toast(msg, ms) {
    ui.toast(msg, ms);
  }
  function fmtMB(bytes) {
    return `${(bytes / 1048576).toFixed(0)} MB`;
  }

  // Keyboard control while the player is visible (only when focus isn't in an editable field).
  document.addEventListener(
    "keydown",
    (e) => {
      if (!isAlive()) return instance.teardown();
      if (!lastPlayerState?.session || picker) return;
      const t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (!(e.altKey && e.shiftKey) || e.ctrlKey || e.metaKey) return;
      if (e.key === "ArrowRight") {
        e.preventDefault();
        control("next");
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        control("prev");
      }
    },
    { signal },
  );

  // Alt+Click any sentence on the page to start reading immediately from that point.
  document.addEventListener(
    "click",
    (e) => {
      if (!isAlive()) return instance.teardown();
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0 || picker) return;
      const t = e.target;
      if (!t || t.tagName === HOST_TAG.toUpperCase() || t.closest?.(HOST_TAG)) return;
      if (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t.tagName)) return;
      e.preventDefault();
      e.stopPropagation();
      let blocks = extractPage(settings.extraction);
      let d = buildDoc(blocks);
      let idx = locateChunk(d, e.clientX, e.clientY, t);
      if (idx < 0 && settings.extraction === "smart") {
        blocks = extractPage("all");
        d = buildDoc(blocks);
        idx = locateChunk(d, e.clientX, e.clientY, t);
      }
      if (idx >= 0) startSession(blocks, idx);
    },
    { capture: true, signal },
  );

  // =====================================================================
  // Player state updates
  // =====================================================================
  function onPlayerState(state) {
    lastPlayerState = state;
    if (state.error) toast(state.error, 6000);
    if (!state.session) {
      clearHighlight();
      userScrolledAway = false;
      ui.setBackVisible(false);
      ui.setResumePrompt(null);
      if (state.endedSession?.status === "ended") {
        savePosition(null, 0);
        ui.setStatus("Finished");
        ui.hideSoon(1800);
      } else ui.hide();
      lastPlayerState = null;
      return;
    }
    if (state.session.index >= 2 && state.session.index !== lastSavedChunkIdx) {
      lastSavedChunkIdx = state.session.index;
      ui.setResumePrompt(null);
      savePosition(state.session.index, state.session.total);
    }
    ui.render(state);
    if (doc) {
      highlightChunk(state.session.index);
      syncWords(state.session);
    }
  }

  // =====================================================================
  // Messages from the service worker
  // =====================================================================
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return false;
    if (msg.settings && msg.type.startsWith("cs:")) settings = { ...DEFAULT_SETTINGS, ...msg.settings };
    const respond = (p) =>
      Promise.resolve(p)
        .then((r) => sendResponse(r ?? { ok: true }))
        .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    switch (msg.type) {
      case "player:state":
        onPlayerState(msg.state);
        sendResponse({ ok: true });
        return false;
      case "player:readingActive":
        externalReadingActive = Boolean(msg.active);
        if (!externalReadingActive && !lastPlayerState?.session) {
          clearTimeout(scrollIdleTimer);
          notifyScrollActivity(false);
        }
        sendResponse({ ok: true });
        return false;
      case "cs:settings":
        settings = { ...DEFAULT_SETTINGS, ...msg.settings };
        if (!settings.highlight) clearHighlight();
        if (!settings.miniPlayer) ui.hide();
        else if (lastPlayerState) ui.render(lastPlayerState);
        sendResponse({ ok: true });
        return false;
      case "cs:readPage":
        respond(readPage(msg.mode));
        return true;
      case "cs:readSelection":
        respond(readSelection());
        return true;
      case "cs:readFromHere":
        respond(readFromHere());
        return true;
      case "cs:pick":
        startPicker({ seedFromContextMenu: !!msg.fromContextMenu });
        sendResponse({ ok: true });
        return false;
      case "cs:getChunks": {
        const blocks = msg.selectionOnly ? extractSelection() : extractPage(msg.mode);
        const d = buildDoc(blocks || []);
        sendResponse({ ok: true, chunks: d.chunks.map((c) => ({ text: c.text })) });
        return false;
      }
      case "cs:pageInfo": {
        const sel = window.getSelection();
        sendResponse({
          ok: true,
          title: document.title,
          hasSelection: !!sel && !sel.isCollapsed && sel.toString().trim().length > 0,
          reading: !!lastPlayerState?.session,
        });
        return false;
      }
      default:
        return false;
    }
  });

  // If a session is already running for this tab (e.g. script re-injected), sync up.
  chrome.runtime.sendMessage({ target: "background", type: "cs:getState" }).then((r) => {
    const st = r?.result;
    if (st?.session && doc) onPlayerState(st);
  }).catch(() => {});
}
