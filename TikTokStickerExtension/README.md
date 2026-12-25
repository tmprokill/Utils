# TikTok Sticker Grabber (Chrome Extension, Manifest V3)

Passively detects TikTok **comment stickers** (`cmt_sticker_struct`), **DM stickers** (JSON / protobuf / base64 payloads), and visible **DOM sticker `<img>` tags** inside your normal Chrome browser tab — and converts them right inside Chrome using a bundled local `ffmpeg.wasm` (`libvpx-vp9` + alpha transparency, no backend or CDN needed).

## Install
1. Open Chrome and go to `chrome://extensions/`.
2. Toggle **Developer mode** ON (top right).
3. Click **Load unpacked** and select:
   ```
   E:\Repos\Utils\TikTokStickerExtension
   ```
4. **Refresh** any already-open TikTok tab so `injected.js` attaches from page start.

## Usage
1. Browse TikTok normally — open a video/photo's **Comments** section or a **DM conversation** and scroll so stickers load.
2. Click the **TikTok Sticker Grabber** toolbar icon.
3. Preview animated `.awebp` thumbnails, then:
   - **Save** converts right in the browser (saves to `Downloads/tiktok-stickers/`):
     - **Static (1 frame):** `512px` `.png` (falls back to static `.webp` if `>512 KB`)
     - **Animated (>1 frames):** `512px` VP9 `.webm` (`yuva420p` alpha, `-auto-alt-ref 0`, `-an`, `≤30 fps`, `≤2.95s`, adaptive bitrate retry until `≤250 KB`)
   - **Copy URL** copies the sticker's direct CDN link
   - **Convert & Save All** converts and saves every detected sticker sequentially (keep the popup open while encoding)
   - **JSON** exports metadata (`sticker_id`, `author`, `sticker_type`, `source`, `url`, dimensions)
   - **Rescan** picks up newly rendered DOM images
   - **Clear** resets the list for the active tab

## Notes
- Local `ffmpeg.wasm` assets live in `vendor/core/` (`ffmpeg-core.js` + `ffmpeg-core.wasm`, ~35 MB total) — nothing is fetched from a CDN at runtime.
- Includes a RIFF/WebP `ANMF` chunk duration reader so animated TikTok stickers keep their exact original speed even when Chrome's `ImageDecoder` reports `0` duration.
- Only runs passively in your normal browser session — it does **not** modify requests, headers, or responses.
