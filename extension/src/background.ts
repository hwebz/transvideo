import { CONFIG_KEY, KEY_KEY, RUN_KEY, emptyRun, normalizeConfig, reason,
  type DemoEvent, type Result, type RunState, type VideoDiscovery, type VodStartResult } from "./shared.js";
import type { Cue } from "../../src/core/index.js";
import { discoverVideo, probePlayer } from "./vod-source.js";
import { readPageMedia, type PageMediaResource } from "./segmented-source.js";

const popupUrl = chrome.runtime.getURL("popup.html");
const offscreenUrl = chrome.runtime.getURL("offscreen.html");
let serial: Promise<unknown> = Promise.resolve();
type ObservedManifest = { frameId: number; documentId?: string; url: string };
const MANIFEST_KEY = "tv-observed-manifests";
const observedManifests = new Map<number, ObservedManifest[]>();
// VOD manifests may be requested only once, long before the user starts
// translation. Keep this short-lived index across service worker suspension.
const restoreManifests = chrome.storage.session.get(MANIFEST_KEY).then(stored => {
  const entries = stored[MANIFEST_KEY] as [number, ObservedManifest[]][] | undefined;
  for (const [tabId, list] of entries ?? []) observedManifests.set(tabId, list);
}).catch(() => {});
let manifestUpdates = restoreManifests;
function updateManifests(update: () => void): void {
  manifestUpdates = manifestUpdates.then(() => {
    update();
    return chrome.storage.session.set({ [MANIFEST_KEY]: [...observedManifests] });
  }).catch(() => {});
}

chrome.webRequest.onHeadersReceived.addListener(details => {
  if (details.tabId < 0 || details.statusCode < 200 || details.statusCode >= 300) return;
  const type = details.responseHeaders?.find(header => header.name.toLowerCase() === "content-type")?.value ?? "";
  if (!/\.(?:m3u8|mpd)(?:[?#]|$)/i.test(details.url) && !/mpegurl|dash\+xml/i.test(type)) return;
  if (details.url.length > 4096) return;
  updateManifests(() => {
    const list = observedManifests.get(details.tabId) ?? [];
    observedManifests.delete(details.tabId);
    observedManifests.set(details.tabId, [{ frameId: details.frameId, documentId: details.documentId, url: details.url },
      ...list.filter(item => item.url !== details.url || item.frameId !== details.frameId)].slice(0, 40));
    while (observedManifests.size > 20) observedManifests.delete(observedManifests.keys().next().value!);
  });
  return undefined;
}, { urls: ["http://*/*", "https://*/*"] }, ["responseHeaders"]);

async function selectPlayer(tabId: number, live: boolean): Promise<{ frameId: number; documentId?: string; playerIndex?: number }> {
  for (let attempt = 0; attempt < 9; attempt++) {
    const frames = await chrome.webNavigation.getAllFrames({ tabId }) ?? [];
    const results = await Promise.all(frames.filter(frame => /^https?:\/\//.test(frame.url)).map(async frame => {
      try {
        const [found] = await chrome.scripting.executeScript({
          target: { tabId, frameIds: [frame.frameId] }, world: "MAIN", func: probePlayer
        });
        return found?.result ? { frameId: frame.frameId, documentId: found.documentId, ...found.result } : undefined;
      } catch { return undefined; }
    }));
    const best = results.filter(item => item !== undefined).sort((a, b) => b.score - a.score)[0];
    if (best && (best.duration > 0 || live || attempt === 8)) return best;
    if (live) return { frameId: 0, documentId: frames.find(frame => frame.frameId === 0)?.documentId };
    await new Promise(resolve => setTimeout(resolve, 350));
  }
  throw new Error("No accessible video player. Play the video, grant media-site access if it uses an iframe, then retry.");
}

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

async function sendTab(tabId: number, message: unknown, frameId = 0): Promise<void> {
  try { await chrome.tabs.sendMessage(tabId, message, { frameId }); } catch { /* Tab/navigation can end the session. */ }
}

async function publish(run: RunState): Promise<void> {
  run.updatedAt = Date.now();
  await chrome.storage.session.set({ [RUN_KEY]: run });
  if (run.tabId !== null) await sendTab(run.tabId, { target: "content", op: "state", run }, run.frameId);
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
    if (run.tabId !== null) await sendTab(run.tabId, { target: "content", op: "stop", runId: run.runId }, run.frameId);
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
    const frame = await selectPlayer(tabId, config.mode === "live");
    run.frameId = frame.frameId;
    run.documentId = frame.documentId;
    run.playerIndex = frame.playerIndex;
    await publish(run);
    const target = { tabId, frameIds: [frame.frameId] };
    await chrome.scripting.executeScript({ target, files: ["content.js"] });
    await sendTab(tabId, { target: "content", op: "setup", run, config }, frame.frameId);
    await ensureOffscreen();
    const media = { id: `tab:${tabId}`, title: tab.title ?? "", sourceLanguage: config.sourceLanguage };
    if (config.mode !== "live") {
      const [found] = await chrome.scripting.executeScript({
        target, world: "MAIN", func: discoverVideo, args: [config.sourceLanguage, config.mode !== "audio", frame.playerIndex]
      });
      const discovery = found?.result as VideoDiscovery | undefined;
      if (discovery) run.playerType = discovery.playerType;
      const hasPluralsightCaptions = discovery?.playerType === "Pluralsight" && Boolean(discovery.captionTracks?.length) && config.mode !== "audio";
      if (discovery && (discovery.duration > 0 || hasPluralsightCaptions)) {
        await manifestUpdates;
        const observed = (observedManifests.get(tabId) ?? []).filter(item => item.frameId === frame.frameId &&
          (!item.documentId || !frame.documentId || item.documentId === frame.documentId)).map(item => item.url);
        discovery.manifestUrls = [...new Set([...(discovery.manifestUrls ?? []), ...observed])].slice(0, 20);
        const response = await chrome.runtime.sendMessage({ target: "offscreen", op: "start-vod",
          runId: run.runId, tabId, frameId: frame.frameId, documentId: frame.documentId, config, apiKey, media, discovery }) as Result<VodStartResult>;
        if (!response?.ok) throw new Error(response && !response.ok ? response.error : "VOD processor did not start");
        const result = response.value;
        if (!result) throw new Error("VOD processor returned no result");
        if ("sourceKind" in result) {
          const next: RunState = { ...run, status: "running", sourceKind: result.sourceKind, mediaProtocol: result.protocol,
            buffering: true, readyRanges: [], message: "Preparing synchronized subtitles and voice" };
          await publish(next);
          return next;
        }
        const origins = [...new Set([...discovery.manifestUrls, ...discovery.mediaUrls].map(raw => {
          const url = new URL(raw);
          return `${url.protocol}//${url.hostname}/*`;
        }))];
        const missing = (await Promise.all(origins.map(async origin =>
          await chrome.permissions.contains({ origins: [origin] }).catch(() => false) ? undefined : new URL(origin).hostname
        ))).filter(Boolean);
        const counts = `${discovery.captionTracks?.length ?? 0} caption tracks, ${discovery.manifestUrls.length} manifests, ${discovery.mediaUrls.length} direct sources`;
        const noMediaPermission = !origins.length && !discovery.captionTracks?.length &&
          !await chrome.permissions.contains({ origins: ["https://*/*", "http://*/*"] });
        const permissionHint = missing.length ? `. Allow additional media sites for ${missing.slice(0, 3).join(", ")}` :
          noMediaPermission ? ". Allow additional media sites, then reload the video page" : "";
        run.prefetchFailure = `${result.failure} (${counts})${permissionHint}`;
        if (config.mode !== "auto") throw new Error(run.prefetchFailure);
      } else if (config.mode === "auto") run.prefetchFailure = "The player has no finite VOD duration";
    }
    // The active-tab grant comes from the user's toolbar action. Chrome 116+
    // allows the stream identifier to be consumed by our offscreen document.
    const sourceKind = config.mode === "captions" ? "live-captions" : "live-audio";
    const streamId = sourceKind === "live-audio" ? await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }) : undefined;
    const response = await chrome.runtime.sendMessage({
      target: "offscreen", op: "start", runId: run.runId, tabId, frameId: frame.frameId, documentId: frame.documentId, config, apiKey, streamId, sourceKind, media
    }) as Result;
    if (!response?.ok) throw new Error(response && !response.ok ? response.error : "Audio processor did not start");
    // Capture startup emits its clock event before this request resolves. Read
    // the latest stored state so that captureStartedAt (and any early events)
    // survive the starting -> running transition.
    const latest = await state();
    const next: RunState = { ...run, ...latest, playerType: run.playerType ?? latest.playerType,
      prefetchFailure: run.prefetchFailure, status: "running", sourceKind,
      message: sourceKind === "live-captions" ? "Waiting for visible captions (enable CC)" :
        config.mode !== "live" ? "Live audio fallback · translation follows captured audio with a delay" : "Listening to tab audio" };
    await sendTab(tabId, { target: "content", op: "buffering", runId: run.runId, hold: false }, frame.frameId);
    await publish(next);
    return next;
  } catch (error) {
    await stopCurrent(reason(error), "error");
    throw error;
  }
}

async function acceptEvent(runId: string, event: DemoEvent): Promise<void> {
  const run = await state();
  if (run.runId !== runId) return;
  if (event.type === "capture") {
    run.captureStartedAt = event.startedAt;
  } else if (run.status !== "running") return;
  else if (event.type === "models") run.models = event.models;
  else if (event.type === "source") run.mediaProtocol = event.protocol;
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
        id: cue.id, start: cue.start, end: cue.end, receivedAt: event.vod ? undefined : Date.now(),
        text: cue.text, translated: cue.translated, provider: cue.provider, quality: cue.quality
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
      if (timing.stage === "translation-request") {
        run.translationRequests = (run.translationRequests ?? 0) + 1;
        if (timing.inputTokens !== undefined) run.inputTokens = (run.inputTokens ?? 0) + timing.inputTokens;
        if (timing.outputTokens !== undefined) run.outputTokens = (run.outputTokens ?? 0) + timing.outputTokens;
      }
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
    if (run.tabId !== null) await sendTab(run.tabId, { target: "content", op: "buffering", runId: run.runId, hold: event.buffering }, run.frameId);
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
  // Source resolution waits on the offscreen response. Fetch requests during
  // that resolution must be served independently of the serialized commands.
  if (fromOffscreen && msg.op === "read-player-media") {
    const read = async () => {
      const run = await state();
      if (run.runId !== msg.runId || !isActive(run) || run.tabId === null || run.frameId === undefined)
        throw new Error("Video player session is no longer active");
      const resource = msg.resource as PageMediaResource;
      const url = new URL(resource?.url);
      const limit = Number(msg.limit);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || !Number.isSafeInteger(limit) || limit <= 0 || limit > 32 * 1024 * 1024)
        throw new Error("Invalid media resource request");
      const range = resource.range;
      if (range && (!Number.isSafeInteger(range.offset) || range.offset < 0 || !Number.isSafeInteger(range.length) || range.length <= 0 || range.length > limit))
        throw new Error("Invalid media byte range");
      const target = run.documentId ? { tabId: run.tabId, documentIds: [run.documentId] } :
        { tabId: run.tabId, frameIds: [run.frameId] };
      const [result] = await chrome.scripting.executeScript({ target, world: "MAIN", func: readPageMedia, args: [resource, limit] });
      if (!result?.result) throw new Error("Player frame returned no media response");
      return result.result;
    };
    void read().then(value => respond({ ok: true, value } satisfies Result),
      error => respond({ ok: false, error: reason(error) } satisfies Result));
    return true;
  }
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
        await sendTab(run.tabId, { target: "content", op: "duck", gain: Number(msg.gain), runId: run.runId }, run.frameId);
      }
      if (msg.op === "finished") return stopCurrent(String(msg.error || "Capture ended"), msg.error ? "error" : "complete");
      if (msg.op === "heartbeat") return;
    }
    if (fromContent) {
      const run = await state();
      if (run.runId !== msg.runId || run.tabId !== sender.tab?.id || (run.frameId ?? 0) !== sender.frameId ||
          (run.documentId && run.documentId !== sender.documentId)) return;
      if (msg.op === "source-changed") return stopCurrent("Video source changed. Start translation again.");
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
  updateManifests(() => { observedManifests.delete(tabId); });
  void enqueue(async () => { const run = await state(); if (isActive(run) && run.tabId === tabId) await stopCurrent("Video tab closed"); });
});
chrome.webNavigation.onCommitted.addListener(details => {
  updateManifests(() => {
    if (details.frameId === 0) observedManifests.delete(details.tabId);
    else {
      const list = observedManifests.get(details.tabId);
      if (list) observedManifests.set(details.tabId, list.filter(item => item.frameId !== details.frameId));
    }
  });
  void enqueue(async () => {
    const run = await state();
    if (isActive(run) && run.tabId === details.tabId && run.frameId === details.frameId &&
        run.documentId && run.documentId !== details.documentId) await stopCurrent("Video frame changed");
  });
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (!change.url && change.status !== "loading") return;
  void enqueue(async () => {
    const run = await state();
    if (isActive(run) && run.tabId === tabId) await stopCurrent("Video page changed");
  });
});
