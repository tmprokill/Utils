"use strict";

const statusEl = document.getElementById("status");
const hintEl = document.getElementById("hint");
const countBadgeEl = document.getElementById("count-badge");
const listEl = document.getElementById("list");
const emptyEl = document.getElementById("empty");
const downloadAllBtn = document.getElementById("download-all-btn");
const exportJsonBtn = document.getElementById("export-json-btn");
const rescanBtn = document.getElementById("rescan-btn");
const clearBtn = document.getElementById("clear-btn");

const CORE_URL = chrome.runtime.getURL("vendor/core/ffmpeg-core.js");
const WASM_URL = chrome.runtime.getURL("vendor/core/ffmpeg-core.wasm");

let currentTabId = null;
let currentStickers = [];
let converterWorker = null;
let nextJobId = 1;
const pendingJobs = new Map();

function setStatus(text) {
  statusEl.textContent = text;
}

function setEncodingHint(visible) {
  hintEl.classList.toggle("hidden", !visible);
}

function ensureWorker() {
  if (converterWorker) return converterWorker;
  converterWorker = new Worker(chrome.runtime.getURL("converter-worker.js"));
  converterWorker.addEventListener("message", (event) => {
    const msg = event.data || {};
    const job = pendingJobs.get(msg.jobId);
    if (!job) return;

    if (msg.type === "PROGRESS") {
      job.onProgress?.(msg.stage, msg.detail);
      return;
    }

    pendingJobs.delete(msg.jobId);
    if (pendingJobs.size === 0) setEncodingHint(false);

    if (msg.type === "DONE") {
      job.resolve(msg);
    } else if (msg.type === "ERROR") {
      job.reject(new Error(msg.error || "Conversion failed"));
    }
  });
  converterWorker.addEventListener("error", (err) => {
    const message = err.message || "Converter worker crashed";
    for (const [id, job] of pendingJobs.entries()) {
      pendingJobs.delete(id);
      job.reject(new Error(message));
    }
    setEncodingHint(false);
    converterWorker = null;
  });
  return converterWorker;
}

function convertSticker(sticker, onProgress) {
  const worker = ensureWorker();
  const jobId = nextJobId++;
  setEncodingHint(true);

  return new Promise((resolve, reject) => {
    pendingJobs.set(jobId, { resolve, reject, onProgress });
    worker.postMessage({
      type: "CONVERT",
      jobId,
      url: sticker.url,
      coreUrl: CORE_URL,
      wasmUrl: WASM_URL
    });
  });
}

function makeBaseFilename(sticker, index) {
  const safeId = (sticker.sticker_id || sticker.asset_hash || `sticker_${index + 1}`)
    .replace(/[^a-zA-Z0-9_-]+/g, "_");
  const safeAuthor = (sticker.author || sticker.source || "tiktok")
    .replace(/[^a-zA-Z0-9_-]+/g, "_");
  return `tiktok-stickers/${safeAuthor}_${safeId}`;
}

async function saveBlob(buffer, mime, filename) {
  const blob = new Blob([buffer], { type: mime });
  const blobUrl = URL.createObjectURL(blob);
  try {
    await chrome.downloads.download({
      url: blobUrl,
      filename,
      saveAs: false,
      conflictAction: "uniquify"
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
  }
}

async function convertAndDownloadSticker(sticker, index, onProgress) {
  const converted = await convertSticker(sticker, onProgress);
  const filename = `${makeBaseFilename(sticker, index)}.${converted.ext}`;
  await saveBlob(converted.buffer, converted.mime, filename);
  return {
    ...converted,
    filename,
    sizeKb: (converted.buffer.byteLength / 1024).toFixed(1)
  };
}

function updateCountsAndButtons() {
  countBadgeEl.textContent = String(currentStickers.length);
  downloadAllBtn.disabled = currentStickers.length === 0;
  exportJsonBtn.disabled = currentStickers.length === 0;
  emptyEl.classList.toggle("hidden", currentStickers.length > 0);
}

const ICONS = {
  download: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0-4.5-4.5M12 15l4.5-4.5M5 19h14"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg>',
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>',
  spinner: '<span class="spinner" aria-hidden="true"></span>'
};

function render(stickers) {
  currentStickers = (stickers || []).slice();
  listEl.innerHTML = "";
  updateCountsAndButtons();

  currentStickers.forEach((sticker, index) => {
    const card = document.createElement("div");
    card.className = "card";

    const preview = document.createElement("div");
    preview.className = "preview";
    const img = document.createElement("img");
    img.src = sticker.url;
    img.alt = sticker.sticker_id || "TikTok sticker";
    img.loading = "lazy";
    // Automatically prune expired, deleted, or malformed sticker URLs that cannot load.
    img.addEventListener("error", () => {
      const idx = currentStickers.indexOf(sticker);
      if (idx !== -1) currentStickers.splice(idx, 1);
      card.remove();
      updateCountsAndButtons();
      setStatus(`Found ${currentStickers.length} loadable sticker(s) on this tab`);
    });
    preview.appendChild(img);

    const pill = document.createElement("span");
    pill.className = "source-pill";
    pill.textContent = sticker.source === "dm-pb" ? "DM" : (sticker.source || "sticker");
    preview.appendChild(pill);

    const meta = document.createElement("div");
    meta.className = "meta";

    const title = document.createElement("div");
    title.className = "meta-title";
    title.textContent = sticker.author ? `@${sticker.author}` : (sticker.source || "sticker");

    const sub = document.createElement("div");
    sub.className = "meta-sub";
    const parts = [];
    if (sticker.sticker_type) parts.push(`type ${sticker.sticker_type}`);
    if (sticker.width && sticker.height) parts.push(`${sticker.width}×${sticker.height}`);
    if (sticker.sticker_id) parts.push(`#${sticker.sticker_id}`);
    sub.textContent = parts.join(" · ") || "Ready to convert";

    meta.appendChild(title);
    meta.appendChild(sub);

    const actions = document.createElement("div");
    actions.className = "card-actions";

    const dlBtn = document.createElement("button");
    dlBtn.className = "btn primary";
    dlBtn.innerHTML = `${ICONS.download}<span>Save</span>`;
    dlBtn.title = "Convert via ffmpeg.wasm (.webm VP9 for animated, .png for static)";
    dlBtn.addEventListener("click", async () => {
      dlBtn.disabled = true;
      dlBtn.classList.remove("is-done");
      dlBtn.innerHTML = `${ICONS.spinner}<span>Working</span>`;
      try {
        const res = await convertAndDownloadSticker(sticker, index, (_stage, detail) => {
          setStatus(detail);
        });
        dlBtn.classList.add("is-done");
        dlBtn.innerHTML = `${ICONS.check}<span>.${res.ext}</span>`;
        setStatus(
          `Saved ${res.filename} (${res.width}×${res.height}, ${res.frameCount}f, ${res.sizeKb} KB)`
        );
      } catch (err) {
        dlBtn.innerHTML = `<span>Error</span>`;
        setStatus(`Convert failed: ${err.message}`);
      } finally {
        setTimeout(() => {
          dlBtn.disabled = false;
          dlBtn.classList.remove("is-done");
          dlBtn.innerHTML = `${ICONS.download}<span>Save</span>`;
        }, 1800);
      }
    });

    const copyBtn = document.createElement("button");
    copyBtn.className = "btn copy-btn";
    copyBtn.innerHTML = `${ICONS.copy}<span>Copy URL</span>`;
    copyBtn.title = "Copy direct CDN URL";
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(sticker.url);
        copyBtn.innerHTML = `${ICONS.check}<span>Copied</span>`;
        setTimeout(() => (copyBtn.innerHTML = `${ICONS.copy}<span>Copy URL</span>`), 1100);
      } catch (err) {
        setStatus(`Copy failed: ${err.message}`);
      }
    });

    actions.appendChild(dlBtn);
    actions.appendChild(copyBtn);

    card.appendChild(preview);
    card.appendChild(meta);
    card.appendChild(actions);
    listEl.appendChild(card);
  });
}

async function sendToTab(message) {
  if (currentTabId == null) return null;
  return chrome.tabs.sendMessage(currentTabId, message);
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id || !tab.url || !tab.url.includes("tiktok.com")) {
    setStatus("Open a tiktok.com tab first.");
    rescanBtn.disabled = true;
    clearBtn.disabled = true;
    render([]);
    return;
  }

  currentTabId = tab.id;
  try {
    const resp = await sendToTab({ type: "GET_STICKERS" });
    render(resp?.stickers || []);
    setStatus(`Found ${currentStickers.length} sticker(s) on this tab`);
  } catch {
    setStatus("Refresh the TikTok tab once after installing.");
    render([]);
  }
}

rescanBtn.addEventListener("click", async () => {
  try {
    const resp = await sendToTab({ type: "RESCAN_DOM" });
    render(resp?.stickers || []);
    setStatus(`Rescanned (+${resp?.added || 0} new from DOM)`);
  } catch {
    setStatus("Refresh the TikTok tab first.");
  }
});

clearBtn.addEventListener("click", async () => {
  try {
    await sendToTab({ type: "CLEAR_STICKERS" });
    render([]);
    setStatus("Cleared list for this tab.");
  } catch {
    render([]);
  }
});

downloadAllBtn.addEventListener("click", async () => {
  if (currentStickers.length === 0) return;
  downloadAllBtn.disabled = true;
  let ok = 0;
  let failed = 0;

  for (let i = 0; i < currentStickers.length; i++) {
    try {
      await convertAndDownloadSticker(currentStickers[i], i, (_stage, detail) => {
        setStatus(`[${i + 1}/${currentStickers.length}] ${detail}`);
      });
      ok++;
    } catch (err) {
      failed++;
      setStatus(`[${i + 1}/${currentStickers.length}] Failed: ${err.message}`);
    }
  }

  setStatus(
    `Done: ${ok} saved${failed ? `, ${failed} failed` : ""} → Downloads/tiktok-stickers/`
  );
  downloadAllBtn.disabled = false;
});

exportJsonBtn.addEventListener("click", async () => {
  if (currentStickers.length === 0) return;
  await saveBlob(
    JSON.stringify(currentStickers, null, 2),
    "application/json",
    "tiktok-stickers/stickers.json"
  );
  setStatus("Saved stickers.json");
});

init();
