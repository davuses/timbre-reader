# Privacy Policy — Timbre

**Last updated:** December 2026

**Timbre — Local AI Read Aloud** runs 100% locally on your device.

## What Data Is Collected
- **None.** Timbre does not collect, log, sell, or transmit your browsing history, page text, audio, settings, or any personally identifiable information to any server.

## How Text-to-Speech Works
- All article extraction, phonemization, and neural speech synthesis run inside your browser using WebGPU or WebAssembly (`onnxruntime-web`) and bundled Misaki lexicons + voice style vectors.
- Nothing you read ever leaves your computer.

## Network Requests
- The **only** external network request Timbre makes is a one-time download of the open-source `Kokoro-82M-v1.0-ONNX-timestamped` model weights from Hugging Face (`https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX-timestamped`).
- Model weights are stored in your browser's local Cache Storage (`transformers-cache`) so future reading sessions work completely offline. You can inspect or clear cached weights at any time in **Timbre Settings**.

## Local Storage
- Your preferences (selected voice, speed, accent blend, highlight preferences, and per-page resume position) are stored locally in Chrome's `chrome.storage.local` on your device.

## Contact
- For questions or issues, open an issue at https://github.com/davuses/timbre-reader/issues.
