import { chromium } from "playwright-core";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  video: { type: "string" }, youtube: { type: "string" }, page: { type: "string" },
  "source-language": { type: "string", default: "en" }, "start-at": { type: "string", default: "0" },
  "hls-dir": { type: "string" }, "dash-dir": { type: "string" },
  "cross-discontinuity": { type: "boolean", default: false },
  "check-source-change": { type: "boolean", default: false },
  out: { type: "string", default: "output/extension-demo/evaluation" },
  seconds: { type: "string", default: "35" }, tts: { type: "boolean", default: false },
  headless: { type: "boolean", default: false }, style: { type: "string", default: "general" },
  voice: { type: "string", default: "default" }, mode: { type: "string", default: "auto" },
  "captions-file": { type: "string" },
  "seek-to": { type: "string" }, "seek-after": { type: "string", default: "6" },
  "system-prompt": { type: "string", default: "" }
} });

if (existsSync(".env")) loadEnvFile(".env");
const extensionPath = resolve("dist/extension");
const manifest = JSON.parse(await readFile(join(extensionPath, "manifest.json"), "utf8"));
const extensionId = [...createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32)]
  .map(c => String.fromCharCode(97 + Number.parseInt(c, 16))).join("");
const output = resolve(values.out);
await mkdir(output, { recursive: true });
const seconds = Number(values.seconds);
let startAt = Number(values["start-at"]);
if (!(seconds > 0 && seconds <= 90)) throw new Error("Choose a benchmark duration of 1–90 seconds");
if (!Number.isFinite(startAt) || startAt < 0) throw new Error("Invalid benchmark start position");
const seekTo = values["seek-to"] === undefined ? undefined : Number(values["seek-to"]);
const seekAfter = Number(values["seek-after"]);
if (seekTo !== undefined && (!Number.isFinite(seekTo) || seekTo < startAt || seekTo >= startAt + seconds ||
    !Number.isFinite(seekAfter) || seekAfter < startAt || seekAfter >= seekTo)) throw new Error("Choose a forward seek during playback");
if (!["auto", "audio", "captions", "live"].includes(values.mode)) throw new Error("Choose auto, audio, captions, or live mode");
if (values.mode === "captions" && !values.youtube && !values.page && !values["captions-file"]) {
  throw new Error("Use --youtube or supply --captions-file for the visible captions benchmark");
}
const apiKey = process.env.NINE_ROUTER_API_KEY?.trim() ?? "";
const config = {
  endpoint: process.env.NINE_ROUTER_BASE_URL || "http://localhost:20128/v1",
  sttModel: process.env.NINE_ROUTER_STT_MODEL || "cx/transcribe",
  llmModel: process.env.NINE_ROUTER_LLM_MODEL || "Daily",
  ttsModel: process.env.NINE_ROUTER_TTS_MODEL || "openrouter/elevenlabs/eleven-v4-turbo/brian",
  voiceId: values.voice, sourceLanguage: values["source-language"], targetLanguage: "vi", style: values.style,
  systemPrompt: values["system-prompt"], dubbing: values.tts, bilingual: true, mode: values.mode, chunkSec: 4, version: 2
};
let server;
const localPath = resolve(values.video ?? "output/extension-demo/real-video.mp4");
let sourceUrl = values.youtube || values.page;
if (values["hls-dir"] || values["dash-dir"]) {
  const dash = Boolean(values["dash-dir"]);
  const root = resolve(values["hls-dir"] || values["dash-dir"]);
  const init = await readFile(join(root, dash ? "init-stream0.m4s" : "init.mp4"));
  const avc = init.indexOf("avcC");
  if (avc < 0) throw new Error("HLS fixture must use H.264 and AAC");
  const codec = init.subarray(avc + 5, avc + 8).toString("hex");
  const files = await readdir(root);
  server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    if (/^\/(?:playlist\.m3u8|manifest\.mpd|init\.mp4|segment\d+\.m4s|init-stream\d+\.m4s|chunk-stream\d+-\d+\.m4s)$/.test(path)) {
      try {
        const data = await readFile(join(root, path.slice(1)));
        res.writeHead(200, { "Content-Type": path.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" :
          path.endsWith(".mpd") ? "application/dash+xml" : "video/mp4" }).end(data);
      } catch { res.writeHead(404).end(); }
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (path === "/") {
      res.end(`<!doctype html><title>Cross-origin HLS player</title><body style="margin:0;background:#101817"><iframe style="width:95vw;height:85vh;border:0" src="http://localhost:${server.address().port}/player"></iframe></body>`);
    } else if (path === "/player") {
      res.end(`<!doctype html><title>Custom MediaSource player</title><body style="margin:0;background:#101817"><video controls style="width:100vw;height:90vh"></video><script>
        const video = document.querySelector("video");
        const mse = new MediaSource();
        video.src = URL.createObjectURL(mse);
        mse.addEventListener("sourceopen", async () => {
          const list = await (await fetch(${JSON.stringify(dash ? "/manifest.mpd" : "/playlist.m3u8")})).text();
          const append = async (sb,path) => {
            const bytes = await (await fetch(path)).arrayBuffer();
            await new Promise((resolve,reject) => {
              sb.addEventListener("updateend", resolve, {once:true});
              sb.addEventListener("error", reject, {once:true});
              sb.appendBuffer(bytes);
            });
          };
          if (${dash}) {
            const v=mse.addSourceBuffer('video/mp4; codecs="avc1.${codec}"');
            const a=mse.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
            const files=${JSON.stringify(files)};
            await Promise.all([[v,0],[a,1]].map(async ([sb,id])=>{
              for (const file of ["init-stream"+id+".m4s", ...files.filter(f=>f.startsWith("chunk-stream"+id+"-")).sort()]) await append(sb,file);
            }));
          } else {
            const sb = mse.addSourceBuffer('video/mp4; codecs="avc1.${codec}, mp4a.40.2"');
            for (const file of ["init.mp4", ...list.split(/\\r?\\n/).filter(line => line.endsWith(".m4s"))]) await append(sb,file);
          }
          mse.endOfStream();
        }, {once:true});
      </script></body>`);
    } else res.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  sourceUrl = `http://127.0.0.1:${server.address().port}/`;
} else if (!sourceUrl) {
  const buffer = await readFile(localPath);
  const captions = values["captions-file"] ? await readFile(resolve(values["captions-file"])) : undefined;
  server = createServer((req, res) => {
    if (req.url === "/captions.vtt" && captions) {
      res.writeHead(200, { "Content-Type": "text/vtt; charset=utf-8" });
      res.end(captions);
      return;
    }
    if (req.url === "/video.mp4") {
      const match = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
      const common = { "Content-Type": "video/mp4", "Accept-Ranges": "bytes" };
      if (match) {
        const start = Number(match[1]), end = Math.min(buffer.length - 1, match[2] ? Number(match[2]) : buffer.length - 1);
        if (end < start) { res.writeHead(416); res.end(); return; }
        res.writeHead(206, { ...common, "Content-Range": `bytes ${start}-${end}/${buffer.length}`, "Content-Length": end - start + 1 });
        res.end(buffer.subarray(start, end + 1));
      } else { res.writeHead(200, { ...common, "Content-Length": buffer.length }); res.end(buffer); }
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Real video evaluation · TransVideo Core</title><style>
      body{background:#101817;color:#ecf6ef;font:15px system-ui;margin:0;min-height:100vh;display:grid;place-items:center}
      main{width:min(940px,90vw)}h1{font-size:20px;font-weight:600;margin:0 0 12px}video{display:block;width:100%;aspect-ratio:16/9;background:#000;border-radius:10px}
      a{color:#9cebc7}p{color:#a8bab0}</style></head><body><main><h1>Nobody Is Ready for What's Coming in AI in 2027?</h1>
      <video id="player" src="/video.mp4" controls playsinline preload="auto">${captions ? '<track kind="captions" src="/captions.vtt" srclang="en" label="English" default>' : ""}</video>
      <p>35-second real video excerpt from <a href="https://www.youtube.com/watch?v=xVgPD4R5teI">the supplied YouTube video</a>.</p></main></body></html>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  sourceUrl = `http://127.0.0.1:${server.address().port}/`;
}

const profile = await mkdtemp(join(tmpdir(), "transvideo-extension-evaluation-"));
const brave = "C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe";
const chrome = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const executablePath = process.env.BROWSER_PATH || (existsSync(brave) ? brave : chrome);
const issues = [];
let context;
let popup;
let tab;
let player;
let discontinuity;
const mediaBoundaries = [];
let finalRun;
const started = Date.now();
function metrics(timings, stage) {
  const list = timings.filter(t => t.stage === stage && t.outcome === "ok" &&
    (!stage.startsWith("live-") || (t.cueCount ?? 0) > 0)).map(t => t.elapsedMs).sort((a, b) => a - b);
  if (!list.length) return null;
  return { count: list.length, meanMs: Math.round(list.reduce((a, b) => a + b, 0) / list.length),
    medianMs: Math.round(list.length % 2 ? list[Math.floor(list.length / 2)] : (list[list.length / 2 - 1] + list[list.length / 2]) / 2),
    p95Ms: Math.round(list[Math.ceil(list.length * .95) - 1]) };
}
async function getRun() { return popup.evaluate(async () => (await chrome.storage.session.get("tv-core-run"))["tv-core-run"]); }
async function waitRun(predicate, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const state = await getRun();
    if (state?.status === "error") throw new Error(state.message);
    if (predicate(state)) return state;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error("Timed out waiting for live extension output");
}

try {
  // The allowlisted ID flag is documented for automated tabCapture tests.
  // This is an isolated browser profile; manual installs use the toolbar action.
  context = await chromium.launchPersistentContext(profile, {
    executablePath, headless: values.headless, viewport: { width: 1280, height: 800 },
    ignoreDefaultArgs: ["--disable-extensions", "--mute-audio"],
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`,
      `--allowlisted-extension-id=${extensionId}`, "--autoplay-policy=no-user-gesture-required",
      "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--window-size=1280,800"]
  });
  context.setDefaultTimeout(20000);
  const worker = context.serviceWorkers().find(worker => worker.url().startsWith(`chrome-extension://${extensionId}/`))
    ?? await context.waitForEvent("serviceworker", { timeout: 30000 });
  console.log("Extension worker:", worker.url());
  tab = context.pages()[0] ?? await context.newPage();
  tab.on("pageerror", error => issues.push(error.message));
  if (values["cross-discontinuity"]) tab.on("response", async response => {
    if (!response.ok() || !(/\.m3u8(?:[?#]|$)/i.test(response.url()) ||
      /mpegurl/i.test(response.headers()["content-type"] || ""))) return;
    try {
      let time = 0;
      const text = await response.text();
      if (!text.includes("#EXT-X-ENDLIST")) return;
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith("#EXTINF:")) time += Number(line.slice(8).split(",")[0]);
        if (line === "#EXT-X-DISCONTINUITY" && time > 15) mediaBoundaries.push(time);
      }
    } catch { /* Only numeric presentation boundaries are retained. */ }
  });
  await tab.goto(sourceUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
  if (values.youtube) {
    const play = tab.locator(".ytp-large-play-button").first();
    if (await play.isVisible().catch(() => false)) await play.click().catch(() => {});
    else await tab.waitForSelector("video", { state: "attached", timeout: 15000 }).catch(() => {});
    if (await play.isVisible().catch(() => false)) await play.click().catch(() => {});
    await tab.evaluate(() => { const video = document.querySelector("video"); if (video?.paused) void video.play().catch(() => {}); });
  }
  for (let attempt = 0; attempt < 60 && !player; attempt++) {
    for (const frame of tab.frames()) {
      const found = await frame.evaluate(() => {
        const video = document.querySelector("video");
        return Boolean(video && video.readyState >= 2 && Number.isFinite(video.duration) && video.duration > 2);
      }).catch(() => false);
      if (found) { player = frame; break; }
    }
    if (!player) await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (!player) throw new Error("No loaded finite video detected in the page or its frames");
  if (values["cross-discontinuity"]) {
    if (!mediaBoundaries.length) await new Promise(resolve => setTimeout(resolve, 2000));
    const duration = await player.evaluate(() => document.querySelector("video").duration);
    discontinuity = mediaBoundaries.sort((a, b) => a - b).find(time => time + seconds < duration);
    if (discontinuity === undefined) throw new Error("No suitable HLS discontinuity found");
    startAt = discontinuity - Math.min(5, seconds / 2);
  }
  if (values.youtube) {
    // Interact with regular player controls when a consent or preroll is present.
    const skip = tab.getByRole("button", { name: /skip ad/i });
    if (await skip.first().isVisible().catch(() => false)) await skip.first().click().catch(() => {});
    await tab.waitForFunction(() => !document.querySelector(".ad-showing"), undefined, { timeout: 30000 });
    if (config.mode === "captions") {
      const subtitles = tab.locator(".ytp-subtitles-button").first();
      if (await subtitles.getAttribute("aria-pressed") !== "true") await subtitles.click();
    }
  }
  await player.evaluate(startAt => {
    const media = document.querySelector("video");
    media.pause(); media.currentTime = startAt; media.muted = false; media.volume = 0.85;
  }, startAt);
  popup = await context.newPage();
  await popup.setViewportSize({ width: 405, height: 800 });
  popup.on("pageerror", error => issues.push(error.message));
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.evaluate(async ({ config, key }) => {
    await chrome.storage.local.set({ "tv-core-config": config });
    await chrome.storage.session.set({ "tv-core-api-key": key });
  }, { config, key: apiKey });
  await popup.reload();
  await popup.waitForSelector("#style option", { state: "attached" });
  const tabId = await popup.evaluate(async ({ url, own }) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find(tab => tab.url === url)?.id ??
      tabs.find(tab => tab.url && !tab.url.startsWith(own) && tab.url.includes("youtube.com/watch"))?.id;
  }, { url: sourceUrl, own: `chrome-extension://${extensionId}` });
  if (!Number.isInteger(tabId)) throw new Error("Cannot find test video tab");
  await tab.bringToFront();
  const playbackStarted = Date.now();
  const response = await popup.evaluate(tabId => chrome.runtime.sendMessage({ target: "background", op: "start", tabId }), tabId);
  if (!response?.ok) throw new Error(response?.error ?? "Capture startup failed");
  const vod = response.value?.sourceKind?.startsWith("vod-");
  if (config.mode !== "live" && !vod) throw new Error("Synchronized prefetch did not resolve a VOD source");
  await player.evaluate(() => {
    const video = document.querySelector("video");
    window.__tvPlayback = { cues: [], pauses: [], lastCue: "", lastPaused: video.paused };
    window.__tvMonitor = setInterval(() => {
      const state = window.__tvPlayback;
      const overlay = document.getElementById("transvideo-core-overlay");
      if (video.paused !== state.lastPaused) {
        state.pauses.push({ paused: video.paused, videoTime: video.currentTime, wallMs: performance.now() });
        state.lastPaused = video.paused;
      }
      const id = overlay?.dataset.cueId;
      if (id && id !== state.lastCue && !video.paused) {
        state.lastCue = id;
        state.cues.push({ id, videoTime: video.currentTime, start: Number(overlay.dataset.cueStart),
          end: Number(overlay.dataset.cueEnd), voiceActive: overlay.dataset.voiceActive === "1" });
      }
    }, 50);
    void video.play().catch(() => {});
  });
  console.log("Real browser playback started:", values.youtube ? "YouTube page" : values.page ? "custom player page" : "downloaded real video clip");
  if (vod) {
    await waitRun(run => run?.translatedCount > 0 && run.firstReadyMs !== undefined && !run.buffering, 90000);
    await player.waitForFunction(() => !document.querySelector("video").paused &&
      Boolean(document.getElementById("transvideo-core-overlay")?.shadowRoot?.getElementById("translated")?.textContent), startAt, { timeout: 30000 });
  } else await waitRun(run => run?.translatedCount > 0, 30000);
  const firstSubtitleMs = Date.now() - playbackStarted;
  const videoTimeAtFirstSubtitle = await player.evaluate(() => document.querySelector("video").currentTime);
  if (vod) {
    await player.waitForFunction(start => document.querySelector("video").currentTime >= start + 2.5 &&
      Boolean(document.getElementById("transvideo-core-overlay")?.shadowRoot?.getElementById("translated")?.textContent), startAt, { timeout: 30000 });
  }
  await tab.screenshot({ path: join(output, "video-overlay.png") });
  console.log("First real translated subtitle displayed");
  let seekRecoveryMs;
  if (seekTo !== undefined) {
    await player.waitForFunction(time => document.querySelector("video").currentTime >= time, seekAfter, { timeout: 90000 });
    const seekStarted = Date.now();
    await player.evaluate(time => { document.querySelector("video").currentTime = time; }, seekTo);
    await player.waitForFunction(time => {
      const v = document.querySelector("video");
      return !v.paused && !v.seeking && v.currentTime >= time + .12;
    }, seekTo, { timeout: 90000 });
    seekRecoveryMs = Date.now() - seekStarted;
    await tab.screenshot({ path: join(output, "after-seek.png") });
  }
  await player.waitForFunction(limit => {
    const video = document.querySelector("video");
    return video?.ended || video?.currentTime >= Math.min(limit, video.duration - .12);
  }, startAt + seconds, { timeout: (seconds + (vod ? 120 : 40)) * 1000 });
  const playback = await player.evaluate(() => {
    clearInterval(window.__tvMonitor);
    return window.__tvPlayback;
  });
  await player.evaluate(() => document.querySelector("video").pause());
  // VAD needs the trailing silence, then the live provider and TTS queues finish.
  if (!vod) await new Promise(resolve => setTimeout(resolve, values.tts ? 9500 : 5500));
  finalRun = await getRun();
  await popup.bringToFront();
  await popup.screenshot({ path: join(output, "popup.png") });
  let sourceChangeStopped;
  if (values["check-source-change"]) {
    await player.evaluate(() => {
      const video = document.querySelector("video");
      video.removeAttribute("src");
      video.load();
    });
    const changed = await waitRun(run => run?.status === "stopped", 15000);
    sourceChangeStopped = changed.message.includes("source changed");
    if (!sourceChangeStopped) throw new Error("Player source change did not invalidate the active run");
  } else {
    const stopped = await popup.evaluate(() => chrome.runtime.sendMessage({ target: "background", op: "stop" }));
    if (!stopped.ok) throw new Error(stopped.error || "Stop failed");
  }
  const summary = { media: values.youtube || values.page || values["hls-dir"] || values["dash-dir"] || localPath, browser: executablePath, extensionId,
    elapsedMs: Date.now() - started, mode: config.mode, dubbing: config.dubbing, style: config.style,
    voice: config.dubbing ? config.voiceId : null, models: finalRun.models,
    sourceKind: finalRun.sourceKind, mediaProtocol: finalRun.mediaProtocol, playerType: finalRun.playerType, frameId: finalRun.frameId, startupMs: finalRun.firstReadyMs,
    readyAheadSec: finalRun.readyAheadSec,
    voiceStartOffsetsMs: finalRun.voiceStartOffsetsMs,
    voiceSourceOffsetsMs: finalRun.voiceSourceOffsetsMs,
    voiceResumeOffsetsMs: finalRun.voiceResumeOffsetsMs,
    subtitleObservations: playback.cues,
    playbackTransitions: playback.pauses,
    seekTo, seekRecoveryMs, startAt, discontinuity, sourceChangeStopped,
    requestedPlaybackSec: seconds, firstSubtitleMs, videoTimeAtFirstSubtitle,
    chunks: finalRun.chunks, translatedCues: finalRun.translatedCount, dropped: finalRun.dropped,
    voicesStarted: finalRun.voicesStarted, voicesFinished: finalRun.voicesFinished,
    stt: metrics(finalRun.timings, "stt-request"), llm: metrics(finalRun.timings, "translation-request"),
    translationLatency: metrics(finalRun.timings, "live-translation"), tts: metrics(finalRun.timings, "tts-request"),
    voiceLatency: metrics(finalRun.timings, "live-voice"), warnings: finalRun.warnings, issues };
  await writeFile(join(output, "browser-evaluation.json"), JSON.stringify({ summary, run: finalRun }, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  if (finalRun.status === "error" || !summary.translatedCues || (config.dubbing && !summary.voicesStarted) || (vod && !playback.cues.length))
    throw new Error("Expected synchronized media translation or actual audio playback was not observed");
} catch (error) {
  if (tab) await tab.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  if (popup) finalRun = await getRun().catch(() => finalRun);
  const message = error instanceof Error ? error.message : String(error);
  await writeFile(join(output, "failure.json"), JSON.stringify({ message, issues, run: finalRun }, null, 2));
  console.error(message);
  process.exitCode = 1;
} finally {
  if (context) await context.close();
  if (server) await new Promise(resolve => server.close(resolve));
}
