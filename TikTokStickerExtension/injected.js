(() => {
  "use strict";

  if (window.__ttStickerGrabberInjected) return;
  window.__ttStickerGrabberInjected = true;

  const MSG_SOURCE = "tt-sticker-grabber-main";
  const STICKER_URL_RE = /https:\/\/p\d+-tiktok-dm-sticker[A-Za-z0-9._~:/?#\[\]@!$&+,;=%-]+/gi;
  const VALID_IMAGE_PATH_RE = /\.(?:awebp|webp|png|gif|jpe?g)$/i;
  const ASSET_HASH_RE = /\/([0-9a-f]{24,40})(?:~|\?|$)/i;
  const IM_HINT_RE = /\/v[12]\/message|\/im\/|get_messages|messages_in_conversation/i;

  function readVarintAtEnd(bytes, endPos) {
    // Check 1- or 2-byte protobuf length varint immediately preceding a URL string.
    if (endPos >= 2 && (bytes[endPos - 2] & 0x80) !== 0 && (bytes[endPos - 1] & 0x80) === 0) {
      const len = (bytes[endPos - 2] & 0x7f) | (bytes[endPos - 1] << 7);
      if (len >= 40 && len <= 1024) return len;
    }
    if (endPos >= 1 && (bytes[endPos - 1] & 0x80) === 0) {
      const len = bytes[endPos - 1];
      if (len >= 40 && len <= 127) return len;
    }
    return 0;
  }

  function cleanExtractedUrl(bytes, text, startIdx, regexMatch) {
    // Prefer exact protobuf length prefix when present so trailing tag bytes never attach.
    const pbLen = readVarintAtEnd(bytes, startIdx);
    let url = pbLen > 0 && startIdx + pbLen <= text.length
      ? text.slice(startIdx, startIdx + pbLen)
      : regexMatch;

    url = url.replace(/\\u0026/gi, "&").replace(/[)"',;]+$/, "");

    // Guard against any trailing protobuf bytes after a URL-encoded x-signature.
    const sigMatch = url.match(/([?&]x-signature=[A-Za-z0-9%+/=_-]+?%3D)/i);
    if (sigMatch && sigMatch.index !== undefined) {
      const afterSig = url.slice(sigMatch.index + sigMatch[1].length);
      if (afterSig && !afterSig.startsWith("&")) {
        url = url.slice(0, sigMatch.index + sigMatch[1].length);
      }
    }

    try {
      const parsed = new URL(url);
      if (!parsed.hostname.endsWith("ibyteimg.com")) return null;
      if (!VALID_IMAGE_PATH_RE.test(parsed.pathname)) return null;
      return parsed.toString();
    } catch {
      return null;
    }
  }

  function emit(stickers) {
    if (!stickers || stickers.length === 0) return;
    window.postMessage({ source: MSG_SOURCE, type: "STICKERS", stickers }, "*");
  }

  function extractHash(url) {
    const match = url.match(ASSET_HASH_RE);
    return match ? match[1].toLowerCase() : null;
  }

  function pickBestUrl(stickerEl) {
    const groups = ["animated_url", "static_url"];
    const resolutions = ["high_resolution_url", "mid_resolution_url", "low_resolution_url"];
    for (const group of groups) {
      const g = stickerEl?.[group];
      if (!g || typeof g !== "object") continue;
      for (const res of resolutions) {
        const r = g[res];
        if (!r || !Array.isArray(r.url_list)) continue;
        const first = r.url_list.find((u) => typeof u === "string" && u.startsWith("http"));
        if (first) {
          return {
            url: first,
            width: Number(r.width) || 0,
            height: Number(r.height) || 0
          };
        }
      }
    }
    return null;
  }

  function parseCommentListJson(text) {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return [];
    }
    const comments = data?.comments;
    if (!Array.isArray(comments)) return [];

    const found = [];
    for (const c of comments) {
      const s = c?.cmt_sticker_struct;
      if (!s || typeof s !== "object") continue;
      const best = pickBestUrl(s);
      if (!best) continue;

      const stickerId = String(s.id || extractHash(best.url) || best.url);
      found.push({
        key: stickerId,
        sticker_id: String(s.id || ""),
        asset_hash: extractHash(best.url) || "",
        author: c?.user?.unique_id || c?.user?.nickname || "",
        sticker_type: Number(s.sticker_type) || 0,
        source: "comment",
        url: best.url,
        width: best.width,
        height: best.height
      });
    }
    return found;
  }

  function extractStickersFromBytes(bytes, sourceLabel) {
    if (!bytes || bytes.length === 0) return [];
    const text = new TextDecoder("latin1").decode(bytes);
    STICKER_URL_RE.lastIndex = 0;

    const seen = new Set();
    const found = [];
    let match;
    while ((match = STICKER_URL_RE.exec(text)) !== null) {
      const rawUrl = match[0];
      const idx = match.index;
      const url = cleanExtractedUrl(bytes, text, idx, rawUrl);
      if (!url) continue;

      const hash = extractHash(url) || url;
      if (seen.has(hash)) continue;
      seen.add(hash);

      // Look in a small window after the URL for TikTok IM protobuf metadata keys.
      const windowSlice = text.slice(idx, idx + 900);
      const idMatch = windowSlice.match(/a:sticker_id.{1,4}?(\d{6,20})/);
      const typeMatch = windowSlice.match(/a:sticker_type.{1,4}?(\d{1,3})/);
      const setMatch = windowSlice.match(/a:sticker_set_id.{1,4}?(\d{1,20})/);

      const stickerId = idMatch ? idMatch[1] : "";
      found.push({
        key: stickerId || hash,
        sticker_id: stickerId,
        sticker_set_id: setMatch ? setMatch[1] : "",
        asset_hash: hash,
        author: "DM",
        sticker_type: typeMatch ? Number(typeMatch[1]) : 0,
        source: sourceLabel,
        url,
        width: 0,
        height: 0
      });
    }
    return found;
  }

  function inspectTextResponse(url, text) {
    if (!text) return;

    if (url.includes("/api/comment/list/")) {
      emit(parseCommentListJson(text));
      return;
    }

    if (text.includes("ibyteimg.com") && text.includes("tiktok-dm-sticker")) {
      const bytes = new TextEncoder().encode(text);
      emit(extractStickersFromBytes(bytes, "dm"));
      return;
    }

    // Handle base64-wrapped protobuf responses on IM endpoints.
    if (IM_HINT_RE.test(url) && text.length > 100 && text.length < 4_000_000) {
      const trimmed = text.trim();
      if (/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
        try {
          const binary = atob(trimmed.replace(/-/g, "+").replace(/_/g, "/"));
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
          }
          emit(extractStickersFromBytes(bytes, "dm-pb"));
        } catch {
          // Not valid base64.
        }
      }
    }
  }

  // Passive fetch observer (reads a clone, never modifies requests/headers/responses).
  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const response = await originalFetch.apply(this, args);
    try {
      const url = typeof args[0] === "string" ? args[0] : (args[0]?.url || response.url || "");
      const ct = (response.headers.get("content-type") || "").toLowerCase();
      const contentLength = Number(response.headers.get("content-length") || "0");
      if (contentLength > 5_000_000) return response;

      if (url.includes("/api/comment/list/") || IM_HINT_RE.test(url) || ct.includes("protobuf")) {
        const clone = response.clone();
        if (ct.includes("protobuf") || ct.includes("octet-stream")) {
          clone.arrayBuffer().then((buf) => {
            emit(extractStickersFromBytes(new Uint8Array(buf), "dm-pb"));
          }).catch(() => {});
        } else {
          clone.text().then((text) => inspectTextResponse(url, text)).catch(() => {});
        }
      }
    } catch {
      // Never break the page.
    }
    return response;
  };

  // Passive XMLHttpRequest observer.
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__ttStickerUrl = typeof url === "string" ? url : String(url || "");
    return originalOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("load", function () {
      try {
        const url = this.__ttStickerUrl || this.responseURL || "";
        if (!url.includes("/api/comment/list/") && !IM_HINT_RE.test(url)) {
          return;
        }
        if (this.responseType === "arraybuffer" && this.response) {
          emit(extractStickersFromBytes(new Uint8Array(this.response), "dm-pb"));
        } else if (!this.responseType || this.responseType === "text") {
          inspectTextResponse(url, this.responseText);
        } else if (this.responseType === "json" && this.response) {
          inspectTextResponse(url, JSON.stringify(this.response));
        }
      } catch {
        // Never break the page.
      }
    });
    return originalSend.apply(this, args);
  };
})();
