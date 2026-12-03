import { VOICES } from "../shared/voices.js";
import { getSettings, saveSettings, resolveModelConfig } from "../shared/settings.js";

const $ = (s) => document.querySelector(s);
let settings = null;
let state = null;
let webgpuAvailable = false;

function bg(msg) {
  return chrome.runtime.sendMessage({ target: "background", ...msg }).then((r) => {
    if (!r) throw new Error("No response");
    if (!r.ok) throw new Error(r.error || "Failed");
    return r.result;
  });
}

function showError(msg) {
  const el = $("#error");
  el.textContent = msg || "";
  el.hidden = !msg;
}

function fmtMB(b) {
  return `${(b / 1048576).toFixed(0)} MB`;
}

function cleanCopy(text) {
  return (text || "").replace(/\s*—\s*/g, ", ");
}

function fmtSpeed(value) {
  const n = Number(value);
  return `${n.toFixed(2).replace(/0$/, "")}×`;
}

function syncSpeedUI(value) {
  const n = Number(value);
  const input = $("#speed");
  const min = Number(input.min);
  const max = Number(input.max);
  const pct = ((n - min) / (max - min)) * 100;
  input.value = String(n);
  input.style.setProperty("--pct", `${Math.max(0, Math.min(100, pct))}%`);
  $("#speed-val").textContent = fmtSpeed(n);
  document.querySelectorAll(".speed-tick").forEach((btn) => {
    btn.classList.toggle("is-active", Math.abs(Number(btn.dataset.speed) - n) < 0.001);
  });
}

// ---------- voice UI ----------
function buildVoiceSelect() {
  const sel = $("#voice");
  sel.innerHTML = "";
  for (const gender of ["Female", "Male"]) {
    const og = document.createElement("optgroup");
    og.label = gender;
    for (const [id, v] of Object.entries(VOICES)) {
      if (v.gender !== gender) continue;
      const opt = document.createElement("option");
      opt.value = id;
      opt.textContent = `${v.name} · ${v.accent} (${v.grade})`;
      og.appendChild(opt);
    }
    sel.appendChild(og);
  }
  sel.value = settings.voice;
  $("#voice-tagline").textContent = cleanCopy(VOICES[settings.voice]?.tagline);
  sel.addEventListener("change", async () => {
    settings = await saveSettings({ voice: sel.value });
    $("#voice-tagline").textContent = cleanCopy(VOICES[sel.value]?.tagline);
  });
}

function bindSpeed() {
  const input = $("#speed");
  syncSpeedUI(settings.speed);
  input.addEventListener("input", () => syncSpeedUI(input.value));
  input.addEventListener("change", async () => {
    settings = await saveSettings({ speed: Number(input.value) });
  });
  document.querySelectorAll(".speed-tick").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const next = Number(btn.dataset.speed);
      syncSpeedUI(next);
      settings = await saveSettings({ speed: next });
    });
  });
}

function syncReadModeHint() {
  $("#read-mode-hint").textContent = settings.extraction === "smart" ? "Main content" : "Full page";
}

// ---------- render ----------
function render() {
  if (!state) return;
  const m = state.model || {};
  const resolved = settings ? resolveModelConfig(settings, webgpuAvailable) : { device: "wasm", dtype: "q8" };
  const activeDevice = m.device || resolved.device;
  const activeDtype = m.dtype || resolved.dtype;
  const devLabel = activeDevice === "webgpu" ? "GPU" : "CPU";
  const devFull = activeDevice === "webgpu" ? "GPU (WebGPU)" : "CPU (WASM)";

  const chip = $("#engine-chip");
  chip.className = "engine-status";
  if (m.status === "ready") {
    chip.textContent = `${devLabel} · ${activeDtype} · Ready`;
    chip.title = `Running on ${devFull} (${activeDtype})`;
    chip.classList.add("is-ready");
  } else if (m.status === "loading") {
    chip.textContent = `${devLabel} · Loading ${m.progress?.pct ?? 0}%`;
    chip.title = `Loading model on ${devFull}`;
    chip.classList.add("is-warn");
  } else if (m.status === "error") {
    chip.textContent = `${devLabel} · Error`;
    chip.title = m.error || "Engine error";
    chip.classList.add("is-err");
  } else if (m.cached) {
    chip.textContent = `${devLabel} · Idle`;
    chip.title = `${devFull} (${activeDtype}), cached and loads on demand`;
  } else {
    chip.textContent = `${devLabel} · Not downloaded`;
    chip.title = `Will run on ${devFull} (${activeDtype}) once downloaded`;
    chip.classList.add("is-warn");
  }

  const mp = $("#model-panel");
  const showModel = m.status === "loading" || m.status === "error" || (m.status !== "ready" && !m.cached);
  mp.hidden = !showModel;
  mp.classList.toggle("is-err", m.status === "error");
  if (showModel) {
    if (m.status === "loading") {
      const p = m.progress || {};
      $("#model-text").textContent = `Downloading voice model… ${p.estimated ? `about ${p.pct}%` : `${p.pct ?? 0}%`} (${fmtMB(p.loaded || 0)}${p.total && !p.estimated ? ` of ${fmtMB(p.total)}` : ""})`;
      $("#btn-load").hidden = true;
    } else if (m.status === "error") {
      $("#model-text").textContent = `Could not load model: ${m.error}`;
      $("#btn-load").hidden = false;
      $("#btn-load").textContent = "Retry";
    } else {
      $("#model-text").textContent = "Voice model downloads once (90 to 330 MB) and stays cached on this device.";
      $("#btn-load").hidden = false;
      $("#btn-load").textContent = "Load model";
    }
    $("#model-bar").style.width = `${m.status === "loading" ? m.progress?.pct ?? 0 : 0}%`;
  }
  const note = $("#model-note");
  note.hidden = !m.note;
  note.textContent = cleanCopy(m.note);

  const s = state.session;
  const np = $("#now-playing");
  np.hidden = !s;
  $("#btn-read").classList.toggle("primary", !s);
  if (s) {
    $("#np-title").textContent = s.title || "";
    $("#np-text").textContent = s.text || "";
    $("#np-fill").style.width = `${(s.index / Math.max(1, s.total)) * 100}%`;
    const label = s.status === "buffering" ? (s.preparing ? "Preparing…" : "Synthesizing…") : s.status === "paused" ? "Paused" : "Reading";
    $("#np-status").textContent = `${label} · ${s.index + 1} / ${s.total}`;
    $("#np-toggle").innerHTML =
      s.status === "paused"
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>';
  }

  if (state.settings?.voice && state.settings.voice !== $("#voice").value) {
    $("#voice").value = state.settings.voice;
    $("#voice-tagline").textContent = cleanCopy(VOICES[state.settings.voice]?.tagline);
  }
}

// ---------- actions ----------
async function act(fn) {
  showError("");
  try {
    await fn();
  } catch (e) {
    showError(e.message || String(e));
  }
}

function bindActions() {
  $("#btn-read").addEventListener("click", () =>
    act(async () => {
      const r = await bg({ type: "ui:readPage", mode: settings.extraction });
      if (r && r.ok === false) throw new Error(r.error);
      window.close();
    }),
  );
  $("#btn-pick").addEventListener("click", () =>
    act(async () => {
      await bg({ type: "ui:pick" });
      window.close();
    }),
  );
  $("#btn-selection").addEventListener("click", () =>
    act(async () => {
      const r = await bg({ type: "ui:readSelection" });
      if (r && r.ok === false) throw new Error(r.error);
      window.close();
    }),
  );
  $("#btn-preview").addEventListener("click", () =>
    act(async () => {
      $("#btn-preview").disabled = true;
      try {
        await bg({ type: "ui:preview", voice: $("#voice").value });
      } finally {
        $("#btn-preview").disabled = false;
      }
    }),
  );
  $("#btn-load").addEventListener("click", () => act(() => bg({ type: "ui:loadModel" })));
  $("#btn-settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
  document
    .querySelectorAll("#now-playing button[data-act]")
    .forEach((b) => b.addEventListener("click", () => act(() => bg({ type: "ui:control", action: b.dataset.act }))));
  $("#np-bar").addEventListener("click", (e) => {
    if (!state?.session) return;
    const r = e.currentTarget.getBoundingClientRect();
    const idx = Math.max(0, Math.min(state.session.total - 1, Math.floor(((e.clientX - r.left) / r.width) * state.session.total)));
    act(() => bg({ type: "ui:control", action: "seekTo", index: idx }));
  });
}

// ---------- init ----------
async function init() {
  settings = await getSettings();
  try {
    webgpuAvailable = !!(navigator.gpu && (await navigator.gpu.requestAdapter({ powerPreference: "high-performance" })));
  } catch {
    webgpuAvailable = false;
  }
  buildVoiceSelect();
  bindSpeed();
  bindActions();
  syncReadModeHint();

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.target === "popup" && msg.type === "state") {
      state = msg.state;
      render();
    }
  });
  chrome.storage.onChanged.addListener(async () => {
    settings = await getSettings();
    syncReadModeHint();
    syncSpeedUI(settings.speed);
    if (settings.voice && settings.voice !== $("#voice").value) {
      $("#voice").value = settings.voice;
      $("#voice-tagline").textContent = cleanCopy(VOICES[settings.voice]?.tagline);
    }
    render();
  });

  try {
    const r = await bg({ type: "ui:getState" });
    state = r.state || { model: { status: "unloaded" }, session: null };
    render();
  } catch (e) {
    state = { model: { status: "error", error: e.message }, session: null };
    render();
  }
  try {
    const info = await bg({ type: "ui:pageInfo" });
    const selHint = $("#sel-hint");
    if (info?.error) {
      selHint.textContent = "Unavailable";
      selHint.classList.remove("has-sel");
      $("#btn-read").disabled = true;
      $("#btn-pick").disabled = true;
      $("#btn-selection").disabled = true;
      showError("Chrome does not allow extensions to run on this page (such as chrome:// pages or the Web Store).");
    } else {
      selHint.textContent = info.hasSelection ? "Text selected" : "Select text first";
      selHint.classList.toggle("has-sel", !!info.hasSelection);
    }
  } catch {}
}

init();
