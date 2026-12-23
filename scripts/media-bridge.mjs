import { createServer } from "node:http";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openProgressive, relayProgressive } from "./progressive-media.mjs";

const exec = promisify(execFile);
const port = Number(process.env.TRANSVIDEO_MEDIA_PORT ?? 20129);
const extensionOrigin = "chrome-extension://mnkgblbfgdbjnkahklghikcjfinkdekc";
const sessions = new Map();
const byVideo = new Map();
const ttl = 10 * 60 * 1000;
const installedModule = join(tmpdir(), "transvideo-youtube-tools");
const pythonEnv = { ...process.env };
if (existsSync(join(installedModule, "yt_dlp"))) {
  pythonEnv.PYTHONPATH = [installedModule, pythonEnv.PYTHONPATH].filter(Boolean).join(process.platform === "win32" ? ";" : ":");
}

function youtubeId(value) {
  const url = new URL(String(value));
  if (url.protocol !== "https:" || url.username || url.password ||
      !["www.youtube.com", "youtube.com", "m.youtube.com", "youtu.be"].includes(url.hostname))
    throw new Error("The local resolver accepts public YouTube video URLs");
  const id = url.hostname === "youtu.be" ? url.pathname.slice(1) :
    url.pathname.startsWith("/shorts/") ? url.pathname.split("/")[2] : url.searchParams.get("v");
  if (!id || !/^[\w-]{11}$/.test(id)) throw new Error("Invalid YouTube video ID");
  return id;
}

async function resolveVideo(id, language, signal, preferCaptions) {
  const source = "https://www.youtube.com/watch?v=" + id;
  const args = ["--no-warnings", "--skip-download", "--no-playlist", "-J", "-f",
    "bestaudio[format_note*=original][protocol*=m3u8]/bestaudio[format_note*=original]/bestaudio[protocol*=m3u8]/bestaudio", source];
  const options = { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 45000, signal, windowsHide: true };
  let result;
  try {
    result = await exec(process.env.YTDLP_PATH || "yt-dlp", args, options);
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("YouTube media resolution failed");
    try {
      result = await exec(process.env.PYTHON_PATH || "python", ["-m", "yt_dlp", ...args], { ...options, env: pythonEnv });
    } catch {
      throw new Error("Install yt-dlp (python -m pip install yt-dlp) to enable YouTube audio prefetch");
    }
  }
  const info = JSON.parse(result.stdout);
  if (info.is_live || !info.url || !(Number(info.duration) > 0)) throw new Error("The video has no finite public audio source");
  const mediaUrl = new URL(info.url);
  if (mediaUrl.protocol !== "https:" || !mediaUrl.hostname.endsWith(".googlevideo.com"))
    throw new Error("Unexpected YouTube media host");
  const sourceLanguage = language === "auto" ? String(info.language || "en").split("-")[0] : language;
  let captions;
  const tracks = [...(info.subtitles?.[sourceLanguage] ?? []), ...(info.automatic_captions?.[sourceLanguage] ?? [])];
  const track = preferCaptions ? tracks.find(candidate => candidate.ext === "json3" && typeof candidate.url === "string") : undefined;
  if (track) {
    try {
      const url = new URL(track.url);
      if (url.protocol === "https:" && ["www.youtube.com", "youtube.com"].includes(url.hostname)) {
        const response = await fetch(url, { headers: info.http_headers || {},
          signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
        if (response.ok) {
          const data = await response.json();
          if (Array.isArray(data.events) && data.events.some(event => event.segs?.length)) captions = data;
        }
      }
    } catch { /* An unavailable caption track falls back to audio. */ }
  }
  return { id, url: mediaUrl.href, duration: Number(info.duration), captions, sourceLanguage,
    headers: info.http_headers || {}, expiresAt: Date.now() + ttl };
}

async function openMedia(body, signal) {
  const id = youtubeId(body.url);
  const language = /^[a-z]{2,3}(?:-[A-Za-z]{2,8})?$/.test(String(body.language)) ? body.language : "auto";
  const preferCaptions = body.preferCaptions !== false;
  const key = id + ":" + language + ":" + preferCaptions;
  let entry = byVideo.get(key);
  if (body.refresh || !entry || entry.expiresAt <= Date.now()) {
    entry = await resolveVideo(id, language, signal, preferCaptions);
    entry.sessionId = randomUUID();
    byVideo.set(key, entry);
    sessions.set(entry.sessionId, entry);
  }
  return { id: entry.sessionId, duration: entry.duration, captions: entry.captions, sourceLanguage: entry.sourceLanguage };
}

async function readPcm(body, signal) {
  const entry = sessions.get(body.id);
  const start = Number(body.start), end = Number(body.end);
  if (!entry || entry.expiresAt <= Date.now()) throw new Error("Media session expired; reopen the video");
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start ||
      end - start > 90 || end > entry.duration + 0.5) throw new Error("Invalid PCM interval");
  const length = end - start;
  const userAgent = typeof entry.headers["User-Agent"] === "string" ? entry.headers["User-Agent"] : undefined;
  const args = ["-nostdin", "-v", "error", ...(userAgent ? ["-user_agent", userAgent] : []),
    ...(entry.kind === "progressive" ? ["-protocol_whitelist", "http,tcp", "-f", entry.format,
      ...(entry.format === "mov" ? ["-enable_drefs", "0"] : [])] : []),
    "-ss", String(start), "-i", entry.url, "-t", String(length), "-map", "0:a:0", "-vn",
    "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1"];
  try {
    const { stdout } = await exec(process.env.FFMPEG_PATH || "ffmpeg", args,
      { encoding: "buffer", maxBuffer: Math.ceil(length * 64000) + 65536, timeout: 45000, signal, windowsHide: true });
    if (stdout.length < Math.max(0, length - 0.5) * 64000) throw new Error("Incomplete audio");
    return stdout;
  } catch { throw new Error("Could not read this audio interval from the public media source"); }
}

async function jsonBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16384) throw new Error("Request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function decodeSegment(req, signal) {
  const format = String(req.headers["x-transvideo-format"] || "");
  const duration = Number(req.headers["x-transvideo-duration"]);
  if (!["mpegts", "mp4", "aac", "mp3", "webm"].includes(format) ||
      !Number.isFinite(duration) || duration <= 0 || duration > 120)
    throw new Error("Unsupported media segment format or duration");
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 36 * 1024 * 1024) throw new Error("Media segment too large");
    chunks.push(chunk);
  }
  const input = Buffer.concat(chunks);
  const max = Math.ceil((duration + 0.6) * 64000);
  const args = ["-nostdin", "-v", "error", "-protocol_whitelist", "pipe",
    "-f", format === "mp4" ? "mov" : format === "webm" ? "matroska" : format,
    "-i", "pipe:0", "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000",
    "-t", String(duration + 0.6), "-f", "f32le", "pipe:1"];
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.FFMPEG_PATH || "ffmpeg", args, {
      windowsHide: true, signal: AbortSignal.any([signal, AbortSignal.timeout(18000)]),
      stdio: ["pipe", "pipe", "ignore"]
    });
    const output = [];
    let total = 0;
    child.stdin.on("error", () => {});
    child.stdout.on("data", chunk => {
      total += chunk.length;
      if (total > max) child.kill();
      else output.push(chunk);
    });
    child.on("error", () => reject(new Error("Could not decode media segment")));
    child.on("close", code => {
      if (code !== 0 || total > max || !total) reject(new Error("Could not decode media segment"));
      else resolve(Buffer.concat(output));
    });
    child.stdin.end(input);
  });
}

const server = createServer(async (req, res) => {
  // This is a loopback-only media adapter. Only the extension origin can use it
  // through a browser; local command-line callers can also test the endpoint.
  const origin = req.headers.origin;
  if (origin && origin !== extensionOrigin) { res.writeHead(403).end(); return; }
  if (origin) res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-TransVideo-Extension, X-TransVideo-Format, X-TransVideo-Duration");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }
  if (req.method === "GET" && req.url === "/health") { res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true,"segmentDecode":true,"progressiveRange":true}'); return; }
  if (["GET", "HEAD"].includes(req.method) && req.url?.startsWith("/media/")) {
    const entry = sessions.get(req.url.slice(7));
    if (!entry || entry.kind !== "progressive" || entry.expiresAt <= Date.now()) { res.writeHead(404).end(); return; }
    relayProgressive(entry, req, res);
    return;
  }
  if (req.method !== "POST" || req.headers["x-transvideo-extension"] !== "1") { res.writeHead(403).end(); return; }
  const controller = new AbortController();
  res.on("close", () => { if (!res.writableEnded) controller.abort(); });
  try {
    if (req.url === "/decode-segment") {
      const pcm = await decodeSegment(req, controller.signal);
      res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(pcm);
      return;
    }
    const body = await jsonBody(req);
    if (req.url === "/open") {
      const data = await openMedia(body, controller.signal);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    } else if (req.url === "/open-progressive") {
      const entry = await openProgressive(body, port, ttl);
      sessions.set(entry.sessionId, entry);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ id: entry.sessionId }));
    } else if (req.url === "/pcm") {
      const pcm = await readPcm(body, controller.signal);
      res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(pcm);
    } else res.writeHead(404).end();
  } catch (error) {
    if (!res.destroyed) res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: error.message }));
  }
});

setInterval(() => {
  for (const [id, entry] of sessions) if (entry.expiresAt <= Date.now()) sessions.delete(id);
  for (const [key, entry] of byVideo) if (entry.expiresAt <= Date.now()) byVideo.delete(key);
}, 60000).unref();
server.listen(port, "127.0.0.1", () => console.log("TransVideo media bridge listening on http://127.0.0.1:" + port));
