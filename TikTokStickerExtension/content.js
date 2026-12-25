(() => {
  "use strict";

  const MSG_SOURCE = "tt-sticker-grabber-main";
  const ASSET_HASH_RE = /\/([0-9a-f]{24,40})(?:~|\?|$)/i;
  const stickers = new Map();

  function extractHash(url) {
    const match = url.match(ASSET_HASH_RE);
    return match ? match[1].toLowerCase() : "";
  }

  function addSticker(item) {
    if (!item || !item.url || !item.url.startsWith("http")) return;
    const hash = item.asset_hash || extractHash(item.url);
    const key = item.key || item.sticker_id || hash || item.url;

    // Prefer richer metadata (e.g. from comment JSON) over a bare DOM entry.
    const existing = stickers.get(key) || (hash ? [...stickers.values()].find((s) => s.asset_hash === hash) : null);
    if (existing) {
      const mergedKey = existing.key;
      stickers.set(mergedKey, {
        ...existing,
        sticker_id: existing.sticker_id || item.sticker_id || "",
        sticker_set_id: existing.sticker_set_id || item.sticker_set_id || "",
        asset_hash: existing.asset_hash || hash,
        author: existing.author && existing.author !== "DOM" ? existing.author : (item.author || existing.author || ""),
        sticker_type: existing.sticker_type || item.sticker_type || 0,
        source: existing.source === "dom" ? (item.source || "dom") : existing.source,
        url: item.url.includes("-full.") ? item.url : existing.url,
        width: Math.max(existing.width || 0, item.width || 0),
        height: Math.max(existing.height || 0, item.height || 0)
      });
      return;
    }

    stickers.set(key, {
      key,
      sticker_id: item.sticker_id || "",
      sticker_set_id: item.sticker_set_id || "",
      asset_hash: hash,
      author: item.author || "",
      sticker_type: item.sticker_type || 0,
      source: item.source || "dom",
      url: item.url,
      width: item.width || 0,
      height: item.height || 0
    });
  }

  function scanDom() {
    const imgs = document.querySelectorAll(
      'img[src*="tiktok-dm-sticker"], img[src*="ibyteimg.com"]'
    );
    let added = 0;
    for (const img of imgs) {
      const src = img.currentSrc || img.src || "";
      if (!src.includes("tiktok-dm-sticker") && !src.includes(".awebp") && !src.includes("sticker")) {
        continue;
      }
      const before = stickers.size;
      addSticker({
        url: src,
        asset_hash: extractHash(src),
        author: "DOM",
        source: "dom",
        width: img.naturalWidth || 0,
        height: img.naturalHeight || 0
      });
      if (stickers.size > before) added++;
    }
    return added;
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.source !== MSG_SOURCE) return;
    if (event.data.type === "STICKERS" && Array.isArray(event.data.stickers)) {
      for (const s of event.data.stickers) {
        addSticker(s);
      }
    }
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return;

    if (message.type === "GET_STICKERS") {
      scanDom();
      sendResponse({ stickers: Array.from(stickers.values()) });
      return true;
    }

    if (message.type === "RESCAN_DOM") {
      const added = scanDom();
      sendResponse({ added, stickers: Array.from(stickers.values()) });
      return true;
    }

    if (message.type === "CLEAR_STICKERS") {
      stickers.clear();
      sendResponse({ stickers: [] });
      return true;
    }
  });
})();
