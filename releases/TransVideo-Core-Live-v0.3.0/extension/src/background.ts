import { CONFIG_KEY, KEY_KEY, RUN_KEY, emptyRun, normalizeConfig, reason,
  type DemoEvent, type Result, type RunState, type VideoDiscovery } from "./shared.js";
import type { Cue } from "../../src/core/index.js";
import { discoverVideo } from "./vod-source.js";

const popupUrl = chrome.runtime.getURL("popup.html");
const offscreenUrl = chrome.runtime.getURL("offscreen.html");
let serial: Promise<unknown> = Promise.resolve();

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = serial.then(fn, fn);
  serial = next.catch(() => {});
  return next;
}

async function state(): Promise<RunState> {
  const stored = await chrome.storage.session.get(RUN_KEY);
  return (stored[RUN_KEY] as RunState | undefined) ?? emptyRun();
}

function isActive(run: RunState): boolean {
  return run.status === "starting" || run.status === "running" || run.status === "stopping";
}

async function sendTab(tabId: number, message: unknown): Promise<void> {
  try { await chrome.tabs.sendMessage(tabId, message); } catch { /* Tab/navigation can end the session. */ }
}

async function publish(run: RunState): Promise<void> {
  run.updatedAt = Date.now();
  await chrome.storage.session.set({ [RUN_KEY]: run });
  if (run.tabId !== null) await sendTab(run.tabId, { target: "content", op: "state", run });
  await chrome.action.setBadgeText({ text: run.status === "running" ? "ON" : run.status === "error" ? "!" : "" });
  await chrome.action.setBadgeBackgroundColor({ color: run.status === "error" ? "#c96249" : "#178c6d" });
}

async function hasOffscreen(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts({ documentUrls: [offscreenUrl] });
  return contexts.some(context => context.contextType === "OFFSCREEN_DOCUMENT");
}

async function ensureOffscreen(): Promise<void> {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: [chrome.offscreen.Reason.USER_MEDIA, chrome.offscreen.Reason.AUDIO_PLAYBACK],
    justification: "Interpret the selected video's audio and play the original audio and optional translated speech."
  });
}

async function closeOffscreen(): Promise<void> {
  if (await hasOffscreen()) await chrome.offscreen.closeDocument();
}

async function stopCurrent(message = "Stopped", terminal: RunState["status"] = "stopped"): Promise<RunState> {
  const run = await state();
  if (isActive(run)) {
    await publish({ ...run, status: "stopping", message: "Stopping…" });
    if (await hasOffscreen()) {
      try { await chrome.runtime.sendMessage({ target: "offscreen", op: "stop", runId: run.runId }); } catch { /* Already closed. */ }
    }
    if (run.tabId !== null) await sendTab(run.tabId, { target: "content", op: "stop", runId: run.runId });
  }
  await closeOffscreen();
  const next = { ...run, status: terminal, message };
  await publish(next);
  return next;
}

async function start(tabId: number): Promise<RunState> {
  if (!Number.isInteger(tabId)) throw new Error("Choose a video tab first");
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || !/^https?:\/\//i.test(tab.url)) throw new Error("Open a regular video webpage first");
  if (isActive(await state())) await stopCurrent();
  const config = normalizeConfig((await chrome.storage.local.get(CONFIG_KEY))[CONFIG_KEY]);
  const apiKey = String((await chrome.storage.session.get(KEY_KEY))[KEY_KEY] ?? "").trim();
  const run: RunState = { ...emptyRun(), runId: crypto.randomUUID(), tabId, title: tab.title ?? "",
    status: "starting", mode: config.mode, bilingual: config.bilingual, dubbing: config.dubbing,
    startedAt: Date.now(), message: "Preparing audio and 9router…" };
  await publish(run);
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    await sendTab(tabId, { target: "content", op: "setup", run, config });
    await ensureOffscreen();
    const media = { id: `tab:${tabId}`, title: tab.title ?? "", sourceLanguage: config.sourceLanguage };
    if (config.mode !== "live") {
      const [found] = await chrome.scripting.executeScript({
        target: { tabId }, world: "MAIN", func: discoverVideo, args: [config.sourceLanguage, config.mode !== "audio"]
      });
      const discovery = found?.result as VideoDiscovery | undefined;
      if (discovery?.duration) {
        const response = await chrome.runtime.sendMessage({ target: "offscreen", op: "start-vod",
          runId: run.runId, tabId, config, apiKey, media, discovery }) as Result<RunState["sourceKind"]>;
        if (!response?.ok) throw new Error(response && !response.ok ? response.error : "VOD processor did not start");
        if (response.value) {
          const next: RunState = { ...run, status: "running", sourceKind: response.value,
            buffering: true, readyRanges: [], message: "Preparing synchronized subtitles and voice" };
          await publish(next);
          return next;
        }
        throw new Error(config.mode === "captions"
          ? "No complete caption track is available. Choose Auto or Audio prefetch for this video."
          : "Could not obtain future audio or captions. For YouTube, start the local media bridge (npm run media:bridge); then retry.");
      }
    }
    // The active-tab grant comes from the user's toolbar action. Chrome 116+
    // allows the stream identifier to be consumed by our offscreen document.
    const sourceKind = config.mode === "captions" ? "live-captions" : "live-audio";
    const streamId = sourceKind === "live-audio" ? await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }) : undefined;
    const response = await chrome.runtime.sendMessage({
      target: "offscreen", op: "start", runId: run.runId, tabId, config, apiKey, streamId, sourceKind, media
    }) as Result;
    if (!response?.ok) throw new Error(response && !response.ok ? response.error : "Audio processor did not start");
    const next: RunState = { ...run, status: "running", sourceKind,
      message: sourceKind === "live-captions" ? "Waiting for visible captions (enable CC)" :
        config.mode !== "live" ? "Live fallback · future audio unavailable (start media bridge for YouTube)" : "Listening to tab audio" };
    await sendTab(tabId, { target: "content", op: "buffering", runId: run.runId, hold: false });
    await publish(next);
    return next;
  } catch (error) {
    await stopCurrent(reason(error), "error");
    throw error;
  }
}

async function acceptEvent(runId: string, event: DemoEvent): Promise<void> {
  const run = await state();
  if (run.runId !== runId || run.status !== "running") return;
  if (event.type === "models") run.models = event.models;
  else if (event.type === "message") run.message = event.message;
  else if (event.type === "transcript") {
    if (event.cues.length) {
      run.pendingTranscript = event.cues.map(cue => cue.text).join(" ");
      if (!run.translation) run.transcript = run.pendingTranscript;
      run.message = "Translating…";
    }
  } else if (event.type === "cues") {
    if (event.cues.length) {
      if (!event.vod) run.transcript = event.cues.map(cue => cue.text).join(" ");
      run.pendingTranscript = undefined;
      if (!event.vod) run.translation = event.cues.map(cue => cue.translated).join(" ");
      run.subtitleQuality = event.cues.some(cue => cue.quality === "source") ? "source" : "translated";
      const known = new Set(run.history.map(cue => cue.id));
      run.translatedCount += event.cues.filter(cue => cue.quality === "translated" && !known.has(cue.id)).length;
      const next = event.cues.map(cue => ({
        id: cue.id, start: cue.start, end: cue.end, text: cue.text, translated: cue.translated, provider: cue.provider, quality: cue.quality
      }));
      const ids = new Set(next.map(cue => cue.id));
      run.history = [...run.history.filter(cue => !ids.has(cue.id)), ...next].sort((a, b) => a.start - b.start);
      if (!event.vod) run.history = run.history.slice(-200);
      if (!event.vod) run.message = run.subtitleQuality === "source" ? "Translation unavailable" : "Live translation";
    }
  } else if (event.type === "timing") {
    const timing = event.timing;
    run.timings.push(timing);
    run.timings = run.timings.slice(-1000);
    if (timing.stage === "live-chunk") run.chunks++;
    if (timing.outcome === "ok") {
      if (timing.stage === "stt-request") run.sttMs = Math.round(timing.elapsedMs);
      if (timing.stage === "translation-request") run.llmMs = Math.round(timing.elapsedMs);
      if (timing.stage === "live-translation") run.latencyMs = Math.round(timing.elapsedMs);
      if (timing.stage === "tts-request") run.ttsMs = Math.round(timing.elapsedMs);
    }
  } else if (event.type === "warning") {
    run.warnings = [...run.warnings, event.message].slice(-30);
    run.message = event.message;
  } else if (event.type === "dropped") {
    run.dropped++;
    run.message = event.reason;
  } else if (event.type === "playback") {
    if (event.status === "started") {
      run.voicesStarted++;
      run.activeVoiceCueIds = event.cueIds;
      if (event.offsetMs !== undefined) {
        if (event.resumed) run.voiceResumeOffsetsMs = [...(run.voiceResumeOffsetsMs ?? []), event.offsetMs].slice(-200);
        else {
          run.voiceStartOffsetsMs = [...(run.voiceStartOffsetsMs ?? []), event.offsetMs].slice(-200);
          if (event.sourceOffsetMs !== undefined) run.voiceSourceOffsetsMs = [...(run.voiceSourceOffsetsMs ?? []), event.sourceOffsetMs].slice(-200);
        }
      }
    } else {
      if (event.status === "finished") run.voicesFinished++;
      run.activeVoiceCueIds = undefined;
    }
  } else if (event.type === "buffer") {
    run.buffering = event.buffering;
    run.readyRanges = event.ranges;
    run.readyAheadSec = event.aheadSec;
    run.positionSec = event.positionSec;
    if (!event.buffering && run.firstReadyMs === undefined) run.firstReadyMs = Date.now() - run.startedAt;
    run.message = event.buffering ? "Buffering synchronized content" : "Synchronized playback";
    const cue = run.history.find(c => c.start <= event.positionSec && c.end > event.positionSec);
    run.transcript = cue?.text ?? "";
    run.translation = cue?.translated ?? "";
    if (run.tabId !== null) await sendTab(run.tabId, { target: "content", op: "buffering", runId: run.runId, hold: event.buffering });
  } else if (event.type === "progress") {
    run.chunks += event.stage === "asr" || (event.stage === "translation" && run.sourceKind === "vod-captions") ? 1 : 0;
    if (run.buffering) run.message = `Preparing ${event.stage}…`;
  }
  await publish(run);
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.target !== "background") return;
  const fromPopup = sender.id === chrome.runtime.id && sender.url?.split("?")[0] === popupUrl;
  const fromOffscreen = sender.id === chrome.runtime.id && sender.url === offscreenUrl;
  const fromContent = sender.id === chrome.runtime.id && sender.tab?.id !== undefined;
  const operation = async (): Promise<unknown> => {
    if (fromPopup) {
      if (msg.op === "status") return state();
      if (msg.op === "start") return start(Number(msg.tabId));
      if (msg.op === "stop") return stopCurrent();
      if (msg.op === "voice") {
        const run = await state();
        if (run.status === "running") {
          const response = await chrome.runtime.sendMessage({
            target: "offscreen", op: "voice", runId: run.runId, voiceId: String(msg.voiceId || "default")
          }) as Result;
          if (!response?.ok) throw new Error(response && !response.ok ? response.error : "Voice update failed");
        }
        return;
      }
    }
    if (fromOffscreen) {
      if (msg.op === "event") return acceptEvent(String(msg.runId), msg.event as DemoEvent);
      const run = await state();
      if (run.runId !== msg.runId || run.status !== "running") return;
      if (msg.op === "duck" && run.tabId !== null) {
        await sendTab(run.tabId, { target: "content", op: "duck", gain: Number(msg.gain), runId: run.runId });
      }
      if (msg.op === "finished") return stopCurrent(String(msg.error || "Capture ended"), msg.error ? "error" : "complete");
      if (msg.op === "heartbeat") return;
    }
    if (fromContent) {
      const run = await state();
      if (run.runId !== msg.runId || run.tabId !== sender.tab?.id) return;
      if (msg.op === "stop") return stopCurrent();
      if (run.status === "running" && run.sourceKind === "live-captions" && msg.op === "caption") {
        const cue = msg.cue as Cue;
        if (typeof cue?.text === "string" && cue.text.length <= 5000 &&
            Number.isFinite(cue.start) && Number.isFinite(cue.end)) {
          await chrome.runtime.sendMessage({ target: "offscreen", op: "caption", runId: run.runId, cue });
        }
      }
      return;
    }
    throw new Error("Unsupported extension request");
  };
  void enqueue(operation).then(value => respond({ ok: true, value } satisfies Result),
    error => respond({ ok: false, error: reason(error) } satisfies Result));
  return true;
});

chrome.tabs.onRemoved.addListener(tabId => {
  void enqueue(async () => { const run = await state(); if (isActive(run) && run.tabId === tabId) await stopCurrent("Video tab closed"); });
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (!change.url && change.status !== "loading") return;
  void enqueue(async () => {
    const run = await state();
    if (isActive(run) && run.tabId === tabId) await stopCurrent("Video page changed");
  });
});
