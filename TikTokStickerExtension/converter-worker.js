"use strict";

const MAX_SIDE = 512;
const MAX_STATIC_BYTES = 512 * 1024;
const MAX_VIDEO_BYTES = 250 * 1024; // Telegram hard cap is 256 KB (262,144 bytes).
const MAX_DURATION_SEC = 2.95;
const MAX_FPS = 30;
const DEFAULT_FRAME_MS = 100;

let ffmpegCore = null;
let ffmpegInitPromise = null;
let ffmpegLogs = [];

function report(jobId, stage, detail) {
  self.postMessage({ type: "PROGRESS", jobId, stage, detail });
}

function fitTo512(width, height) {
  if (width <= 0 || height <= 0) {
    throw new Error(`Invalid sticker dimensions: ${width}x${height}`);
  }
  let newW;
  let newH;
  if (width >= height) {
    newW = MAX_SIDE;
    newH = Math.max(2, Math.round(height * (MAX_SIDE / width)));
  } else {
    newH = MAX_SIDE;
    newW = Math.max(2, Math.round(width * (MAX_SIDE / height)));
  }
  // Keep even dimensions for VP9 yuva420p.
  if (newW % 2 !== 0) newW -= 1;
  if (newH % 2 !== 0) newH -= 1;
  return {
    width: Math.max(2, Math.min(MAX_SIDE, newW)),
    height: Math.max(2, Math.min(MAX_SIDE, newH))
  };
}

function readWebpAnmfDurations(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 12) return [];
  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (riff !== "RIFF" || webp !== "WEBP") return [];

  const view = new DataView(buffer);
  const durations = [];
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const size = view.getUint32(pos + 4, true);
    if (id === "ANMF" && size >= 16 && pos + 8 + 15 <= bytes.length) {
      const dur = bytes[pos + 20] | (bytes[pos + 21] << 8) | (bytes[pos + 22] << 16);
      durations.push(dur);
    }
    pos += 8 + size + (size & 1);
  }
  return durations;
}

async function ensureFfmpeg(coreUrl, wasmUrl, jobId) {
  if (ffmpegCore) return ffmpegCore;
  if (!ffmpegInitPromise) {
    ffmpegInitPromise = (async () => {
      report(jobId, "loading-ffmpeg", "Loading ffmpeg.wasm…");
      importScripts(coreUrl);
      const core = await self.createFFmpegCore({
        mainScriptUrlOrBlob: `${coreUrl}#${btoa(JSON.stringify({ wasmURL: wasmUrl }))}`
      });
      core.setLogger(({ message }) => {
        if (message) {
          ffmpegLogs.push(message);
          if (ffmpegLogs.length > 40) ffmpegLogs.shift();
        }
      });
      ffmpegCore = core;
      return core;
    })();
  }
  return ffmpegInitPromise;
}

function safeUnlinkAll(core, dir) {
  try {
    const entries = core.FS.readdir(dir);
    for (const name of entries) {
      if (name === "." || name === "..") continue;
      try {
        core.FS.unlink(`${dir}/${name}`);
      } catch {
        // Ignore cleanup failure.
      }
    }
    core.FS.rmdir(dir);
  } catch {
    // Directory may not exist.
  }
}

async function decodeFrames(buffer, contentType, jobId) {
  if (typeof ImageDecoder === "undefined") {
    throw new Error("Chrome ImageDecoder API is not available in this browser version.");
  }

  const normalizedType = contentType && contentType.startsWith("image/")
    ? contentType.split(";")[0].trim()
    : "image/webp";

  const anmfDurations = readWebpAnmfDurations(buffer);
  const decoder = new ImageDecoder({ data: buffer, type: normalizedType });

  try {
    await decoder.tracks.ready;
    const track = decoder.tracks.selectedTrack;
    const frameCount = track ? Math.max(1, track.frameCount || 1) : 1;

    report(jobId, "decoding", `Decoding ${frameCount} frame(s)…`);

    const frames = [];
    const durationsMs = [];

    for (let i = 0; i < frameCount; i++) {
      const result = await decoder.decode({ frameIndex: i });
      const vf = result.image;
      const srcW = vf.displayWidth || vf.codedWidth;
      const srcH = vf.displayHeight || vf.codedHeight;
      const target = fitTo512(srcW, srcH);

      const canvas = new OffscreenCanvas(target.width, target.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(vf, 0, 0, target.width, target.height);

      let durMs = vf.duration ? vf.duration / 1000 : 0;
      if (durMs <= 0 && i < anmfDurations.length && anmfDurations[i] > 0) {
        durMs = anmfDurations[i];
      }
      if (durMs <= 0) {
        durMs = DEFAULT_FRAME_MS;
      }

      vf.close();
      frames.push({ canvas, width: target.width, height: target.height });
      durationsMs.push(durMs);
    }

    return { frames, durationsMs };
  } finally {
    try {
      decoder.close();
    } catch {
      // Ignore close error.
    }
  }
}

async function encodeStatic(frame) {
  const pngBlob = await frame.canvas.convertToBlob({ type: "image/png" });
  if (pngBlob.size <= MAX_STATIC_BYTES) {
    return {
      ext: "png",
      mime: "image/png",
      buffer: await pngBlob.arrayBuffer(),
      width: frame.width,
      height: frame.height,
      frameCount: 1,
      durationSeconds: 0
    };
  }

  let webpBlob = null;
  for (const quality of [0.92, 0.85, 0.75, 0.65]) {
    webpBlob = await frame.canvas.convertToBlob({ type: "image/webp", quality });
    if (webpBlob.size <= MAX_STATIC_BYTES) break;
  }

  return {
    ext: "webp",
    mime: "image/webp",
    buffer: await webpBlob.arrayBuffer(),
    width: frame.width,
    height: frame.height,
    frameCount: 1,
    durationSeconds: 0
  };
}

async function encodeAnimated(frames, durationsMs, coreUrl, wasmUrl, jobId) {
  const core = await ensureFfmpeg(coreUrl, wasmUrl, jobId);

  const cumulativeMs = [];
  let totalMs = 0;
  for (const d of durationsMs) {
    totalMs += d;
    cumulativeMs.push(totalMs);
  }

  const sourceDurationSec = Math.max(totalMs / 1000, 0.05);
  const outputDurationSec = Math.min(sourceDurationSec, MAX_DURATION_SEC);
  const speedScale = sourceDurationSec / outputDurationSec;
  const effectiveFps = (frames.length / sourceDurationSec) * speedScale;
  const targetFps = Math.max(1, Math.min(MAX_FPS, Math.round(effectiveFps * 100) / 100));
  const totalOutFrames = Math.max(2, Math.floor(outputDurationSec * targetFps));
  const actualDurationSec = Math.round((totalOutFrames / targetFps) * 1000) / 1000;

  const workDir = `/work_${jobId}`;
  safeUnlinkAll(core, workDir);
  core.FS.mkdir(workDir);

  try {
    report(jobId, "preparing", `Preparing ${totalOutFrames} frames (${targetFps} fps)…`);

    // Cache encoded PNG bytes per unique source frame to avoid re-encoding duplicated frames.
    const pngCache = new Map();
    let srcIdx = 0;
    for (let i = 0; i < totalOutFrames; i++) {
      const outTMs = (i / targetFps) * 1000;
      const srcTMs = Math.min(totalMs - 0.001, outTMs * speedScale);
      while (srcIdx < cumulativeMs.length - 1 && cumulativeMs[srcIdx] <= srcTMs) {
        srcIdx++;
      }

      let pngBytes = pngCache.get(srcIdx);
      if (!pngBytes) {
        const blob = await frames[srcIdx].canvas.convertToBlob({ type: "image/png" });
        pngBytes = new Uint8Array(await blob.arrayBuffer());
        pngCache.set(srcIdx, pngBytes);
      }

      const padded = String(i).padStart(4, "0");
      core.FS.writeFile(`${workDir}/frame_${padded}.png`, pngBytes);
    }

    const outPath = `${workDir}/out.webm`;
    const attempts = [
      { bitrate: 360, crf: 32, maxFps: null, cpuUsed: 4 },
      { bitrate: 260, crf: 36, maxFps: 24, cpuUsed: 5 },
      { bitrate: 180, crf: 40, maxFps: 20, cpuUsed: 5 },
      { bitrate: 120, crf: 45, maxFps: 15, cpuUsed: 5 },
      { bitrate: 80, crf: 50, maxFps: 12, cpuUsed: 5 }
    ];

    let lastBytes = null;
    for (let idx = 0; idx < attempts.length; idx++) {
      const a = attempts[idx];
      const outFps = a.maxFps && targetFps > a.maxFps ? a.maxFps : targetFps;
      report(jobId, "encoding", `Encoding VP9 (${idx + 1}/${attempts.length}, ${a.bitrate}k)…`);

      ffmpegLogs = [];
      core.reset();
      const args = [
        "-y",
        "-hide_banner",
        "-loglevel", "error",
        "-framerate", String(targetFps),
        "-i", `${workDir}/frame_%04d.png`,
        "-an",
        "-t", String(MAX_DURATION_SEC),
        "-c:v", "libvpx-vp9",
        "-pix_fmt", "yuva420p",
        "-auto-alt-ref", "0",
        "-b:v", `${a.bitrate}k`,
        "-crf", String(a.crf),
        "-deadline", "good",
        "-cpu-used", String(a.cpuUsed),
        "-r", String(outFps),
        outPath
      ];

      const ret = core.exec(...args);
      if (ret !== 0) {
        throw new Error(`ffmpeg.wasm failed (code ${ret}): ${ffmpegLogs.join(" | ")}`);
      }

      const rawOut = core.FS.readFile(outPath);
      lastBytes = rawOut.slice().buffer;
      if (lastBytes.byteLength <= MAX_VIDEO_BYTES) {
        return {
          ext: "webm",
          mime: "video/webm",
          buffer: lastBytes,
          width: frames[0].width,
          height: frames[0].height,
          frameCount: totalOutFrames,
          durationSeconds: actualDurationSec
        };
      }
    }

    throw new Error(`Encoded sticker exceeds 256 KB Telegram limit (${lastBytes ? lastBytes.byteLength : 0} bytes).`);
  } finally {
    safeUnlinkAll(core, workDir);
  }
}

self.addEventListener("message", async (event) => {
  const { type, jobId, url, coreUrl, wasmUrl } = event.data || {};
  if (type !== "CONVERT") return;

  try {
    report(jobId, "downloading", "Downloading sticker…");
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} while downloading sticker`);
    }

    const contentType = response.headers.get("content-type") || "image/webp";
    const buffer = await response.arrayBuffer();

    const { frames, durationsMs } = await decodeFrames(buffer, contentType, jobId);
    if (frames.length === 0) {
      throw new Error("No frames decoded from sticker.");
    }

    const result = frames.length === 1
      ? await encodeStatic(frames[0])
      : await encodeAnimated(frames, durationsMs, coreUrl, wasmUrl, jobId);

    self.postMessage(
      {
        type: "DONE",
        jobId,
        ...result
      },
      [result.buffer]
    );
  } catch (err) {
    self.postMessage({
      type: "ERROR",
      jobId,
      error: err instanceof Error ? err.message : String(err)
    });
  }
});
