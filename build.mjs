// Production & watch bundler for Timbre Chrome Extension (Manifest V3).
import * as esbuild from "esbuild";
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(ROOT, "dist");
const IS_WATCH = process.argv.includes("--watch");

const BUNDLED_VOICES = [
  "af_heart",
  "af_bella",
  "af_sarah",
  "bf_emma",
  "bf_isabella",
  "am_michael",
  "am_fenrir",
  "am_puck",
  "bm_george",
  "bm_fable",
];

const ORT_RUNTIME_FILES = [
  "ort-wasm-simd-threaded.jsep.mjs",
  "ort-wasm-simd-threaded.jsep.wasm",
  "ort-wasm-simd-threaded.asyncify.mjs",
  "ort-wasm-simd-threaded.asyncify.wasm",
  "ort-wasm-simd-threaded.mjs",
  "ort-wasm-simd-threaded.wasm",
];

const STATIC_PAIRS = [
  ["src/popup/popup.html", "popup/popup.html"],
  ["src/popup/popup.css", "popup/popup.css"],
  ["src/options/options.html", "options/options.html"],
  ["src/options/options.css", "options/options.css"],
  ["src/shared/tokens.css", "shared/tokens.css"],
  ["src/offscreen/offscreen.html", "offscreen/offscreen.html"],
  ["src/content/content.css", "content.css"],
];

async function stageAssets() {
  await mkdir(DIST, { recursive: true });

  // Manifest (optional 4th version segment during local dev reloads so Chrome refreshes SW)
  const manifest = JSON.parse(await readFile(path.join(ROOT, "src/manifest.json"), "utf8"));
  if (process.env.TIMBRE_DEV_BUILD) {
    manifest.version = `${manifest.version}.${Math.floor(Date.now() / 1000) % 65535}`;
  }
  await writeFile(path.join(DIST, "manifest.json"), JSON.stringify(manifest, null, 2));

  // Static UI & asset folders
  await Promise.all([
    ...STATIC_PAIRS.map(([from, to]) => cp(path.join(ROOT, from), path.join(DIST, to))),
    cp(path.join(ROOT, "src/fonts"), path.join(DIST, "fonts"), { recursive: true }),
    cp(path.join(ROOT, "src/icons"), path.join(DIST, "icons"), { recursive: true }),
  ]);

  // ONNX Runtime Web WASM binaries
  const ortSrc = path.join(ROOT, "node_modules/onnxruntime-web/dist");
  const ortDst = path.join(DIST, "ort");
  await mkdir(ortDst, { recursive: true });
  for (const file of ORT_RUNTIME_FILES) {
    const full = path.join(ortSrc, file);
    if (existsSync(full)) await cp(full, path.join(ortDst, file));
  }

  // Bundled voice style vectors
  const voicesDst = path.join(DIST, "voices");
  await mkdir(voicesDst, { recursive: true });
  for (const id of BUNDLED_VOICES) {
    await cp(path.join(ROOT, "node_modules/kokoro-js/voices", `${id}.bin`), path.join(voicesDst, `${id}.bin`));
  }

  // Bundled Misaki gzipped lexicons
  const lexDst = path.join(DIST, "lexicons");
  await mkdir(lexDst, { recursive: true });
  for (const file of ["us.json.gz", "gb.json.gz"]) {
    await cp(path.join(ROOT, "src/engine/lexicons", file), path.join(lexDst, file));
  }

  // Third-party license notices
  const licDst = path.join(DIST, "licenses");
  await mkdir(licDst, { recursive: true });
  await cp(path.join(ROOT, "LICENSE"), path.join(licDst, "timbre.txt"));
  await cp(path.join(ROOT, "src/engine/lexicons/MISAKI_LICENSE.txt"), path.join(licDst, "misaki.txt"));
  for (const [pkg, outName] of [
    ["@mozilla/readability", "readability.txt"],
    ["kokoro-js", "kokoro-js.txt"],
    ["phonemizer", "phonemizer.txt"],
    ["onnxruntime-web", "onnxruntime-web.txt"],
  ]) {
    const lic = path.join(ROOT, "node_modules", pkg, "LICENSE");
    if (existsSync(lic)) await cp(lic, path.join(licDst, outName));
  }
}

const SHARED_ESBUILD = {
  bundle: true,
  platform: "browser",
  target: ["chrome116"],
  logLevel: "info",
  sourcemap: false,
  legalComments: "none",
  minify: false,
};

const TARGETS = [
  { entryPoints: [path.join(ROOT, "src/background.js")], outfile: path.join(DIST, "background.js"), format: "esm" },
  { entryPoints: [path.join(ROOT, "src/content/content.js")], outfile: path.join(DIST, "content.js"), format: "iife" },
  { entryPoints: [path.join(ROOT, "src/offscreen/offscreen.js")], outfile: path.join(DIST, "offscreen/offscreen.js"), format: "esm" },
  {
    entryPoints: [path.join(ROOT, "src/offscreen/worker.js")],
    outdir: path.join(DIST, "offscreen"),
    format: "esm",
    splitting: true,
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
  },
  { entryPoints: [path.join(ROOT, "src/popup/popup.js")], outfile: path.join(DIST, "popup/popup.js"), format: "esm" },
  { entryPoints: [path.join(ROOT, "src/options/options.js")], outfile: path.join(DIST, "options/options.js"), format: "esm" },
];

async function main() {
  await rm(DIST, { recursive: true, force: true });
  await stageAssets();

  if (IS_WATCH) {
    const contexts = await Promise.all(TARGETS.map((t) => esbuild.context({ ...SHARED_ESBUILD, ...t })));
    await Promise.all(contexts.map((c) => c.watch()));
    console.log("Watching for changes...");
    return;
  }

  await Promise.all(TARGETS.map((t) => esbuild.build({ ...SHARED_ESBUILD, ...t })));
  for (const t of TARGETS) {
    const out = t.outfile || path.join(t.outdir, path.basename(t.entryPoints[0]));
    const info = await stat(out);
    console.log(`${path.relative(DIST, out)}: ${(info.size / 1024).toFixed(0)} KB`);
  }
  console.log(`\nBuilt -> ${DIST}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
