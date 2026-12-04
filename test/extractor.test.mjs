// Real Chrome CDP test suite for the 3-stage guarded live-DOM article extractor.
// Tests: Wikipedia (infobox/TOC/link-dense intro/footnotes/math/References),
//        News/Substack (post-with-comments guard/inline newsletter/Tailwind related links/Comments),
//        Academic paper ("Related Work" preserved, "References" cut off),
//        Sparse page fallback.
import { spawn, execSync } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIST = path.join(ROOT, "dist");
const PROFILE = path.join(ROOT, "test", ".chrome-profile");
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGES = {
  "/wiki": `<!doctype html><html><body>
    <nav>Main Page | Random Article | Donate</nav>
    <div id="content">
      <div class="infobox">Infobox Population 12,000,000 Coordinates 35N 139E</div>
      <div class="toc">Contents: 1 History 2 Science 3 References</div>
      <h1>Quantum Computing</h1>
      <p><a href="#q">Quantum computing</a> is a <a href="#m">multidisciplinary</a> field comprising aspects of <a href="#c">computer science</a>, <a href="#p">physics</a>, and <a href="#ma">mathematics</a> that utilizes <a href="#qm">quantum mechanics</a> to solve complex problems faster than on classical computers<sup class="reference"><a href="#cite-1">[1]</a></sup>.</p>
      <p>Experimental processors now sample 10<sup>6</sup> circuit configurations per second<a role="doc-noteref" href="#fn2">2</a> across superconducting cryogenic arrays.</p>
      <h2>References</h2>
      <div class="reflist"><ol><li>Nielsen &amp; Chuang 2010.</li><li>Arute et al. 2019.</li></ol></div>
      <div class="navbox">Navigation box links A B C</div>
    </div>
  </body></html>`,

  "/news": `<!doctype html><html><body>
    <header><a href="/">Home</a><a href="/tech">Tech</a><a href="/science">Science</a></header>
    <div class="cookie-banner">We use cookies to personalize ads. Accept All.</div>
    <div class="post-with-comments">
      <article>
        <h1>How Local Neural Audio Took Over the Browser</h1>
        <p>Running speech synthesis directly on WebGPU eliminates cloud latency and keeps sensitive reading history completely private on the user's laptop.</p>
        <div class="newsletter-signup">Subscribe to our daily newsletter! Enter your email for weekly updates.</div>
        <p>Engineers replaced multi-gigabyte cloud pipelines with compact 82-million-parameter models paired with deterministic linguistic lexicons for crisp cadence.</p>
        <div class="css-9x4k2">
          <a href="/a">Ten Laptops to Buy in 2026</a>
          <a href="/b">Why Rust Won Systems Programming</a>
          <a href="/c">Best Headphones Under $200</a>
          <a href="/d">Inside Modern Browser Engines</a>
        </div>
        <p>The result is sub-second playback start with real-time word-by-word highlighting across both desktop and mobile viewports.</p>
        <h3>Comments (42)</h3>
        <div class="comment-list"><p>First! Great article, thanks for sharing this insight with everyone here today.</p></div>
      </article>
    </div>
  </body></html>`,

  "/paper": `<!doctype html><html><body>
    <main>
      <h1>Efficient On-Device Speech Synthesis</h1>
      <p>We present an architecture for streaming neural text-to-speech inside WebAssembly and WebGPU workers with strict zero-stutter time budgets.</p>
      <h2>Related Work</h2>
      <p>Prior browser-based synthesizers relied on concatenative engines or remote APIs, which introduced network jitter and privacy concerns for enterprise readers.</p>
      <h2>References</h2>
      <p>Kim et al., FastSpeech 2, ICLR 2021. Should not be read aloud.</p>
    </main>
  </body></html>`,

  "/sparse": `<!doctype html><html><body>
    <div class="card">Short status update: deployment succeeded cleanly.</div>
  </body></html>`,

  "/split-article": `<!doctype html><html><head><title>Inside the Local Audio Revolution | The Daily Example</title><style>.hidden-mobile{display:none}</style></head><body>
    <header class="site-header">
      <nav><a href="/">Home</a><a href="/markets">Markets</a><a href="/opinion">Opinion</a></nav>
      <div class="hero-head">
        <h1>Inside the Local Audio Revolution</h1>
        <span class="hidden-mobile">Inside the Local Audio Revolution</span>
        <button>Subscribe for $1</button>
      </div>
    </header>
    <div class="page-grid">
      <div class="story-part-one">
        <p>For decades, natural-sounding text-to-speech required sending private reading material to remote cloud servers with metered API pricing and noticeable network latency.</p>
        <p>Recent breakthroughs in compact neural acoustics models allow an 82-million-parameter network to run right inside a desktop web browser using WebGPU or multi-threaded WebAssembly.</p>
      </div>
      <div class="mid-promo-banner"><p>Advertisement: Try CloudCorp Enterprise today.</p><a href="/ad1">Learn more</a><a href="/ad2">Pricing</a><a href="/ad3">Demo</a></div>
      <figure>
        <img src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=" alt="studio" />
        <figcaption>Photo: Jane Doe / Getty Images</figcaption>
      </figure>
      <div class="story-part-two">
        <p>By combining deterministic linguistic lexicons with timestamped phoneme durations, browsers can now highlight every spoken word directly on the live page without modifying page markup.</p>
        <p>Readers keep full privacy over financial reports, internal memos, and personal drafts while enjoying responsive playback across newsrooms and technical documentation.</p>
      </div>
    </div>
  </body></html>`,

  "/shadow": `<!doctype html><html><body>
    <div id="host"></div>
    <script>
      const root = document.getElementById("host").attachShadow({ mode: "open" });
      root.innerHTML = '<article><h1>Shadow DOM Article</h1><p>Modern web component frameworks render entire articles inside open shadow roots that naive DOM cloning cannot see.</p><p>Timbre falls back cleanly to its live shadow-aware walker so every paragraph is still read aloud and highlighted.</p></article>';
    </script>
  </body></html>`,
};

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(PAGES[req.url] || "<html><body>404</body></html>");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const p = spawn(CHROME, [
  "--remote-debugging-port=9248",
  `--user-data-dir=${PROFILE}`,
  "--enable-unsafe-extension-debugging",
  "--no-first-run", "--no-default-browser-check",
  "--window-position=-2400,-2400", "--window-size=1280,800",
  "about:blank",
], { stdio: "ignore" });

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

try {
  let ver = null;
  for (let i = 0; i < 40; i++) {
    try { ver = await fetch("http://127.0.0.1:9248/json/version").then((r) => r.json()); break; } catch {}
    await sleep(250);
  }
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pend = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { const x = pend.get(m.id); pend.delete(m.id); m.error ? x.rej(new Error(m.error.message)) : x.res(m.result); }
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => { pend.set(++id, { res, rej }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const attach = async (targetId) => { const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }); await send("Runtime.enable", {}, sessionId); return sessionId; };
  const ev = async (sid, expr) => { const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };

  const { id: extId } = await send("Extensions.loadUnpacked", { path: DIST });
  await sleep(500);
  const { targetId: optTid } = await send("Target.createTarget", { url: `chrome-extension://${extId}/options/options.html` });
  const optSid = await attach(optTid);
  await sleep(300);

  async function extract(route) {
    const { targetId: tid } = await send("Target.createTarget", { url: `http://127.0.0.1:${port}${route}` });
    await sleep(600);
    const chunks = await ev(optSid, `(async () => {
      const tabs = await chrome.tabs.query({ url: "http://127.0.0.1:${port}${route}" });
      const r = await chrome.tabs.sendMessage(tabs[0].id, { type: "cs:getChunks", mode: "smart" });
      return r.chunks.map(c => c.text);
    })()`);
    await send("Target.closeTarget", { targetId: tid });
    return chunks.join(" | ");
  }

  // 1. Wikipedia
  const wiki = await extract("/wiki");
  console.log("[wiki]  ", wiki);
  assert(wiki.includes("Quantum computing is a multidisciplinary field"), "wiki should keep link-dense intro <p>");
  assert(wiki.includes("106 circuit configurations"), "wiki should keep math superscript 10^6");
  assert(!wiki.includes("[1]"), "wiki should strip [1] reference");
  assert(!wiki.includes("second2"), "wiki should strip doc-noteref footnote");
  assert(!wiki.includes("Infobox"), "wiki should skip infobox");
  assert(!wiki.includes("Contents:"), "wiki should skip TOC");
  assert(!wiki.includes("Nielsen"), "wiki should skip References");
  assert(!wiki.includes("Navigation box"), "wiki should skip navbox");

  // 2. News / Substack
  const news = await extract("/news");
  console.log("[news]  ", news);
  assert(news.includes("Running speech synthesis directly on WebGPU"), "news should NOT drop .post-with-comments wrapper");
  assert(news.includes("sub-second playback start"), "news should keep all body paragraphs");
  assert(!news.includes("We use cookies"), "news should skip cookie banner");
  assert(!news.includes("Subscribe to our daily newsletter"), "news should skip inline newsletter");
  assert(!news.includes("Ten Laptops"), "news should skip obfuscated Tailwind related links");
  assert(!news.includes("Comments (42)"), "news should stop at Comments heading");
  assert(!news.includes("First! Great article"), "news should skip comments");

  // 3. Academic paper
  const paper = await extract("/paper");
  console.log("[paper] ", paper);
  assert(paper.includes("Related Work"), "paper MUST preserve 'Related Work' heading");
  assert(paper.includes("Prior browser-based synthesizers"), "paper MUST preserve Related Work prose");
  assert(!paper.includes("FastSpeech 2"), "paper should stop at References");

  // 4. Sparse fallback
  const sparse = await extract("/sparse");
  console.log("[sparse]", sparse);
  assert(sparse.includes("deployment succeeded cleanly"), "sparse page should fall back cleanly");

  // 5. Split article with external <h1> in <header>, mid-article ad, hidden duplicate, and Getty photo credit
  const { targetId: splitTid } = await send("Target.createTarget", { url: `http://127.0.0.1:${port}/split-article` });
  const splitSid = await attach(splitTid);
  await sleep(600);
  const splitChunks = await ev(optSid, `(async () => {
    const tabs = await chrome.tabs.query({ url: "http://127.0.0.1:${port}/split-article" });
    const r = await chrome.tabs.sendMessage(tabs[0].id, { type: "cs:getChunks", mode: "smart" });
    return r.chunks.map(c => c.text);
  })()`);
  const leakedAttrs = await ev(splitSid, `document.querySelectorAll("[data-timbre-rid]").length`);
  await send("Target.closeTarget", { targetId: splitTid });
  const split = splitChunks.join(" | ");
  console.log("[split] ", split);
  assert(leakedAttrs === 0, `expected 0 data-timbre-rid attributes on live DOM, found ${leakedAttrs}`);
  assert(split.includes("Inside the Local Audio Revolution"), "split article should re-attach external <h1> headline");
  assert(split.includes("For decades, natural-sounding text-to-speech"), "split article should keep part one");
  assert(split.includes("By combining deterministic linguistic lexicons"), "split article should merge & keep part two");
  assert(!split.includes("Subscribe for $1"), "split article should skip header button");
  assert(!split.includes("CloudCorp Enterprise"), "split article should strip mid-article promo");
  assert(!split.includes("Getty Images"), "split article should strip Getty photo credit figcaption");

  // 6. Shadow DOM fallback
  const shadow = await extract("/shadow");
  console.log("[shadow]", shadow);
  assert(shadow.includes("Shadow DOM Article"), "shadow DOM fallback should preserve heading");
  assert(shadow.includes("live shadow-aware walker"), "shadow DOM fallback should preserve body prose");

  console.log("\nALL 6 ADVERSARIAL EXTRACTOR TESTS PASSED!");
  ws.close();
} finally {
  server.close();
  try { execSync(`taskkill /F /T /PID ${p.pid}`, { stdio: "ignore" }); } catch {}
}
