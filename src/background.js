// Timbre MV3 Service Worker: coordinates popup, content scripts, context menus, shortcuts, and the offscreen audio engine.
import { getSettings, onSettingsChanged } from "./shared/settings.js";

const OFFSCREEN_PAGE = "offscreen/offscreen.html";
const MODEL_CACHE_NAME = "transformers-cache";
const ALLOWED_URL_PATTERNS = ["http://*/*", "https://*/*", "file:///*"];

const EMPTY_STATE = Object.freeze({
  model: { status: "unloaded", progress: { pct: 0, loaded: 0, total: 0 } },
  session: null,
});

let cachedState = null;
let activeReadingTabId = null;
let creatingOffscreen = null;

// --- Offscreen engine lifecycle ---
async function hasOffscreenDoc() {
  const docs = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return docs.length > 0;
}

async function ensureOffscreenDoc(trigger = "") {
  if (await hasOffscreenDoc()) return;
  if (!creatingOffscreen) {
    console.info(`[Timbre] launching audio engine (${trigger})`);
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PAGE,
        reasons: ["WORKERS", "BLOBS"],
        justification: "Synthesizes neural speech in a Web Worker and schedules Web Audio playback.",
      })
      .catch((err) => {
        if (!String(err).includes("Only a single offscreen")) throw err;
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

async function callEngine(payload) {
  await ensureOffscreenDoc(payload.type);
  const reply = await chrome.runtime.sendMessage({ ...payload, target: "offscreen" });
  if (!reply) throw new Error("Audio engine did not respond");
  if (!reply.ok) throw new Error(reply.error || "Audio engine error");
  return reply.result;
}

async function callEngineIfAlive(payload, fallback = null) {
  if (!(await hasOffscreenDoc())) return fallback;
  return callEngine(payload);
}

async function shutdownOffscreenIfIdle() {
  if (!(await hasOffscreenDoc())) return;
  try {
    const state = await callEngine({ type: "getState" });
    if (state?.session || state?.model?.status === "loading") return;
  } catch {}
  await chrome.offscreen.closeDocument().catch(() => {});
  cachedState = { ...EMPTY_STATE, model: { ...EMPTY_STATE.model, cached: await isModelCached() } };
  chrome.runtime.sendMessage({ target: "popup", type: "state", state: cachedState }).catch(() => {});
}

// --- Model Cache Storage inspection ---
async function isModelCached() {
  try {
    const store = await caches.open(MODEL_CACHE_NAME);
    const reqs = await store.keys();
    return reqs.some((r) => /\.onnx/i.test(r.url));
  } catch {
    return false;
  }
}

async function inspectModelCache() {
  const stats = { entries: 0, bytes: 0 };
  try {
    const store = await caches.open(MODEL_CACHE_NAME);
    for (const req of await store.keys()) {
      const res = await store.match(req);
      if (!res) continue;
      stats.entries++;
      const headerBytes = Number(res.headers.get("content-length"));
      stats.bytes += headerBytes || (await res.clone().arrayBuffer()).byteLength;
    }
  } catch (err) {
    stats.error = String(err);
  }
  return stats;
}

// --- Content script bridge ---
async function messageTab(tabId, payload, { autoInject = true } = {}) {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch (err) {
    if (!autoInject) throw err;
    try {
      await chrome.scripting.insertCSS({ target: { tabId }, files: ["content.css"] });
      await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    } catch {
      throw new Error("This page can't be read (Chrome restricts extensions on system pages).");
    }
    return chrome.tabs.sendMessage(tabId, payload);
  }
}

async function getCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error("No active browser tab");
  return tab;
}

async function dispatchTabAction(tabId, action, extra = {}) {
  const settings = await getSettings();
  return messageTab(tabId, { type: `cs:${action}`, settings, ...extra });
}

function notifyActiveTabReading(active, excludeTabId = null) {
  chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
    if (tab?.id != null && tab.id !== excludeTabId) {
      chrome.tabs.sendMessage(tab.id, { type: "player:readingActive", active }).catch(() => {});
    }
  }).catch(() => {});
}

function fanOutState(state) {
  const wasActive = activeReadingTabId != null;
  cachedState = state;
  const targetTab = state.session?.tabId ?? state.endedSession?.tabId ?? activeReadingTabId;
  if (state.session) activeReadingTabId = state.session.tabId;
  else if (state.endedSession) activeReadingTabId = null;

  if (targetTab != null) {
    chrome.tabs.sendMessage(targetTab, { type: "player:state", state }).catch(() => {});
  }
  const nowActive = activeReadingTabId != null;
  if (nowActive !== wasActive) notifyActiveTabReading(nowActive, targetTab);
  chrome.runtime.sendMessage({ target: "popup", type: "state", state }).catch(() => {});
}

// --- Playback control helper ---
async function dispatchControl(action, payload = {}) {
  switch (action) {
    case "pause":
    case "resume":
    case "toggle":
    case "stop":
    case "next":
    case "prev":
      return callEngineIfAlive({ type: action });
    case "seekTo":
      return callEngineIfAlive({ type: "seekTo", index: payload.index });
    default:
      throw new Error(`Unsupported control action: ${action}`);
  }
}

// --- Central message router ---
async function handleMessage(msg, sender) {
  switch (msg.type) {
    case "state":
      fanOutState(msg.state);
      return;

    case "offscreenReady": {
      const settings = await getSettings();
      chrome.runtime.sendMessage({ target: "offscreen", type: "settings", settings }).catch(() => {});
      return;
    }

    case "engineIdle":
      await shutdownOffscreenIfIdle();
      return;

    case "cs:play": {
      const tabId = sender.tab?.id;
      if (tabId == null) throw new Error("Missing sender tab");
      const settings = await getSettings();
      activeReadingTabId = tabId;
      return callEngine({
        type: "play",
        tabId,
        chunks: msg.chunks,
        startIndex: msg.startIndex || 0,
        title: msg.title,
        settings,
      });
    }

    case "cs:control":
      return dispatchControl(msg.action, msg);

    case "cs:scrollActivity":
      chrome.runtime.sendMessage({ target: "offscreen", type: "scrollActivity", active: Boolean(msg.active) }).catch(() => {});
      return;

    case "cs:getState":
      return cachedState;

    case "ui:getState": {
      const state = (await callEngineIfAlive({ type: "getState" }, null)) || { ...EMPTY_STATE };
      state.model = { ...state.model, cached: await isModelCached() };
      return { state, readingTabId: activeReadingTabId };
    }

    case "ui:readPage": {
      ensureOffscreenDoc("readPage").catch(() => {});
      const tab = await getCurrentTab();
      return dispatchTabAction(tab.id, "readPage", { mode: msg.mode });
    }

    case "ui:readSelection": {
      ensureOffscreenDoc("readSelection").catch(() => {});
      const tab = await getCurrentTab();
      return dispatchTabAction(tab.id, "readSelection");
    }

    case "ui:pick": {
      const tab = await getCurrentTab();
      return dispatchTabAction(tab.id, "pick");
    }

    case "ui:pageInfo": {
      const tab = await getCurrentTab();
      try {
        return await dispatchTabAction(tab.id, "pageInfo");
      } catch (err) {
        return { error: String(err.message || err), url: tab.url, title: tab.title };
      }
    }

    case "ui:control":
      return dispatchControl(msg.action, msg);

    case "ui:preview":
      return callEngine({ type: "preview", voice: msg.voice, text: msg.text });

    case "ui:loadModel":
      return callEngine({ type: "preload", settings: await getSettings() });

    case "ui:reloadModel":
      return callEngine({ type: "reloadModel" });

    case "ui:unloadModel":
      await callEngineIfAlive({ type: "unload" });
      await shutdownOffscreenIfIdle();
      return;

    case "ui:cacheInfo":
      return inspectModelCache();

    case "ui:clearCache":
      if (await hasOffscreenDoc()) await callEngine({ type: "clearCache" });
      else await caches.delete(MODEL_CACHE_NAME);
      await shutdownOffscreenIfIdle();
      return { ok: true };

    default:
      throw new Error(`Unhandled message type: ${msg.type}`);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || (msg.target && msg.target !== "background")) return false;
  handleMessage(msg, sender)
    .then((result) => sendResponse({ ok: true, result }))
    .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true;
});

// --- Live settings broadcast ---
async function preloadIfConfigured() {
  const settings = await getSettings();
  if (Number(settings.idleUnload) === 0) {
    callEngine({ type: "preload", settings }).catch((err) => console.warn("[Timbre] preload failed:", err));
  }
}

onSettingsChanged((settings) => {
  chrome.runtime.sendMessage({ target: "offscreen", type: "settings", settings }).catch(() => {});
  if (Number(settings.idleUnload) === 0) preloadIfConfigured();
  if (activeReadingTabId != null) {
    chrome.tabs.sendMessage(activeReadingTabId, { type: "cs:settings", settings }).catch(() => {});
  }
});

// --- Context menu items ---
const CONTEXT_ITEMS = [
  { id: "read-page", title: "Read this page aloud", contexts: ["page"] },
  { id: "read-selection", title: "Read selection aloud", contexts: ["selection"] },
  { id: "read-from-here", title: "Start reading from here", contexts: ["page", "link", "image", "selection"] },
  { id: "pick-element", title: "Pick an element to read…", contexts: ["page", "selection", "link", "image"] },
  { id: "sep", type: "separator", contexts: ["all"] },
  { id: "toggle", title: "Play / pause reading", contexts: ["all"] },
  { id: "stop", title: "Stop reading", contexts: ["all"] },
];

function registerContextMenus() {
  chrome.contextMenus.removeAll(() => {
    for (const item of CONTEXT_ITEMS) {
      chrome.contextMenus.create({
        id: item.id,
        title: item.title,
        type: item.type || "normal",
        contexts: item.contexts,
        documentUrlPatterns: ALLOWED_URL_PATTERNS,
      });
    }
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;
  try {
    switch (info.menuItemId) {
      case "read-page":
        await dispatchTabAction(tab.id, "readPage");
        break;
      case "read-selection":
        await dispatchTabAction(tab.id, "readSelection");
        break;
      case "read-from-here":
        await dispatchTabAction(tab.id, "readFromHere");
        break;
      case "pick-element":
        await dispatchTabAction(tab.id, "pick", { fromContextMenu: true });
        break;
      case "toggle":
        await dispatchControl("toggle");
        break;
      case "stop":
        await dispatchControl("stop");
        break;
    }
  } catch (err) {
    console.warn("[Timbre] context menu failed:", err);
  }
});

// --- Keyboard shortcuts ---
async function resolveReadingTabId() {
  if (activeReadingTabId != null) return activeReadingTabId;
  if (!(await hasOffscreenDoc())) return null;
  try {
    const state = await callEngine({ type: "getState" });
    cachedState = state;
    activeReadingTabId = state?.session?.tabId ?? null;
    return activeReadingTabId;
  } catch {
    return null;
  }
}

chrome.commands.onCommand.addListener(async (command, tab) => {
  try {
    const target = tab?.id ? tab : await getCurrentTab();
    if (command === "read-selection") {
      await dispatchTabAction(target.id, "readSelection");
    } else if (command === "pick-element") {
      await dispatchTabAction(target.id, "pick");
    } else if (command === "stop") {
      await dispatchControl("stop");
    }
  } catch (err) {
    console.warn("[Timbre] shortcut failed:", err);
  }
});

// --- Tab close / navigation / activation cleanup ---
chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (activeReadingTabId != null && tabId !== activeReadingTabId) {
    chrome.tabs.sendMessage(tabId, { type: "player:readingActive", active: true }).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (tabId === (await resolveReadingTabId())) dispatchControl("stop").catch(() => {});
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (changeInfo.status === "loading" && tabId === (await resolveReadingTabId())) {
    dispatchControl("stop").catch(() => {});
  }
});

// --- Extension install / update / browser startup ---
chrome.runtime.onInstalled.addListener(async (details) => {
  registerContextMenus();
  if (details.reason === "install" || details.reason === "update") {
    const tabs = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
    for (const tab of tabs) {
      if (!tab.id) continue;
      chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ["content.css"] }).catch(() => {});
      chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] }).catch(() => {});
    }
  }
  preloadIfConfigured();
});

chrome.runtime.onStartup.addListener(() => {
  registerContextMenus();
  preloadIfConfigured();
});
