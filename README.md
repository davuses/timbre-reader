# Timbre — Local AI Read Aloud

Read any web page aloud with neural voices running **100% locally in Chrome** (WebGPU or multi-threaded WebAssembly). No cloud API, no account, no subscription — nothing you read ever leaves your device.

## Highlights
- **100% On-Device Inference:** Powered by [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) (`onnx-community/Kokoro-82M-v1.0-ONNX-timestamped`, Apache-2.0) on `onnxruntime-web` with automatic WebGPU / code-split pure WASM selection.
- **10 Curated English Voices + Voice Blending:** 6 American (`Heart`, `Bella`, `Sarah`, `Michael`, `Fenrir`, `Puck`) and 4 British (`Emma`, `Isabella`, `George`, `Fable`) voices bundled directly in the extension.
- **Natural Pronunciation (Misaki G2P):** Bundled US & GB Misaki lexicons with grouped eSpeak-NG fallback, currency/symbol expansion (`$1.2tn`, `50%`, `M&A`, `30°C`), decades, Roman numerals, and context-aware uppercase initialisms (`US`, `IPO`, `IMF`, etc.).
- **Word-by-Word Highlighting:** Synchronized sentence and word highlights via Chrome's CSS Custom Highlight API (`::highlight`), dark-page adaptive colors, smart auto-scroll, and clean footnote/citation/URL skipping.
- **3-Stage Smart Article Extractor:** Isolates the main article body, filters navigation/sidebar/related-link clutter, and preserves headings, lists, and quotes.
- **Tactile Mini-Player & OS Controls:** Compact in-page floating player (closed Shadow DOM), `Alt+Click` to start reading anywhere, per-page resume position, keyboard shortcuts, and OS media-key (`MediaSession`) integration.

## Development

```bash
npm install
npm test
npm run build   # outputs unpacked extension to ./dist
npm run pack    # builds and zips ./release/timbre-v<version>.zip
```

Load `./dist` via `chrome://extensions` → **Developer mode** → **Load unpacked**.

## License & Third-Party Credits
Timbre is licensed under the **Apache License 2.0** (see [LICENSE](LICENSE)).

Third-party open-source components used:
- **[Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M)** (hexgrad) — Apache-2.0
- **[Misaki](https://github.com/hexgrad/misaki)** US/GB G2P lexicons — Apache-2.0
- **[ONNX Runtime Web](https://github.com/microsoft/onnxruntime)** — MIT
- **[phonemizer / eSpeak-NG](https://github.com/xenova/phonemizer.js)** — GPL-3.0 / Apache-2.0 wrapper
- **[Plus Jakarta Sans](https://github.com/tokotype/PlusJakartaSans)** — SIL Open Font License 1.1

All third-party licenses are bundled in `dist/licenses/`.
