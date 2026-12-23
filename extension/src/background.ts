import { CONFIG_KEY, KEY_KEY, RUN_KEY, SUMMARY_KEY, TRANSCRIPT_KEY, SUMMARY_TRANSCRIPT_KEY, emptyRun, emptySummary, normalizeConfig, reason,
  type DemoEvent, type Result, type RunState, type SummaryCheckpoint, type SummaryJob, type SummaryState, type TranscriptRecord, type VideoDiscovery, type VodStartResult } from "./shared.js";
import { mergeCues, fetchYouTubeTranscript, youtubeVideoId, checkAbort, type Cue, type Media, type SummaryTranscript, type VideoSummary, type SummaryProgress } from "../../src/core/index.js";
import { discoverVideo, probePlayer } from "./vod-source.js";
import { readPageMedia, type PageMediaResource } from "./segmented-source.js";

const popupUrl = chrome.runtime.getURL("popup.html");
const offscreenUrl = chrome.runtime.getURL("offscreen.html");
let serial: Promise<unknown> = Promise.resolve();
let preparingSummary: { id: string; controller: AbortController } | undefined;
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

type SelectedPlayer = { frameId: number; documentId?: string; playerIndex?: number; closedShadowPlayer?: boolean; host?: string; fallbackReason?: string };

async function selectPlayer(tabId: number, mode: RunState["mode"]): Promise<SelectedPlayer> {
  let diagnostic = "No accessible video player. Play the video and retry.";
  let topDocumentId: string | undefined;
  let hasEmbeddedFrames = false;
  const live = mode === "live";
  for (let attempt = 0; attempt < 18; attempt++) {
    const frames = await chrome.webNavigation.getAllFrames({ tabId }) ?? [];
    topDocumentId = frames.find(frame => frame.frameId === 0)?.documentId;
    hasEmbeddedFrames = frames.some(frame => frame.frameId !== 0);
    const blockedHosts = new Set<string>();
    const results = await Promise.all(frames.filter(frame => /^(?:https?:\/\/|blob:|about:(?:blank|srcdoc)$)/i.test(frame.url)).map(async frame => {
      try {
        const [found] = await chrome.scripting.executeScript({
          target: { tabId, frameIds: [frame.frameId] }, world: "ISOLATED", func: probePlayer,
          args: [attempt % 4 === 0 || attempt === 17]
        });
        return found?.result ? { frameId: frame.frameId, documentId: found.documentId, host: new URL(frame.url).hostname || undefined, ...found.result } : undefined;
      } catch (error) {
        if (/permission|cannot access|not allowed/i.test(reason(error))) {
          try { const host = new URL(frame.url).hostname; if (host) blockedHosts.add(host); } catch { /* An opaque frame may have no hostname. */ }
        }
        return undefined;
      }
    }));
    const best = results.filter(item => item !== undefined).sort((a, b) => b.score - a.score)[0];
    if (best && (best.duration > 0 || live || attempt === 17)) return best;
    if (live) return { frameId: 0, documentId: topDocumentId };
    diagnostic = blockedHosts.size ? `No accessible video player. Frame access missing for ${[...blockedHosts].slice(0, 4).join(", ")}. Allow additional media sites and reload the page.` :
      `No accessible video player in ${frames.length} frame(s). Wait for the video to start playing and retry.`;
    if (attempt < 17) await new Promise(resolve => setTimeout(resolve, 400));
  }
  // Auto can still interpret audible tab audio when a custom iframe does not
  // expose a usable video clock. Make the failed prefetch reason visible.
  if (mode === "auto") {
    const tab = await chrome.tabs.get(tabId);
    const dailymotion = tab.url && /(^|\.)dailymotion\.com$/i.test(new URL(tab.url).hostname);
    if (tab.audible || (hasEmbeddedFrames && dailymotion)) return { frameId: 0, documentId: topDocumentId, fallbackReason: diagnostic };
  }
  throw new Error(diagnostic);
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

async function summaryState(): Promise<SummaryState> {
  return (await chrome.storage.session.get(SUMMARY_KEY))[SUMMARY_KEY] as SummaryState | undefined ?? emptySummary();
}

async function publishSummary(summary: SummaryState): Promise<void> {
  const next = { ...summary, updatedAt: Date.now() };
  await chrome.storage.session.set({ [SUMMARY_KEY]: next });
  if (next.tabId !== null && youtubeVideoId(next.pageUrl ?? ""))
    void sendTab(next.tabId, { target: "summary-page", op: "state", summary: next });
}

async function rememberTranscript(runId: string, cues: readonly Cue[]): Promise<void> {
  if (!cues.length) return;
  const stored = (await chrome.storage.session.get(TRANSCRIPT_KEY))[TRANSCRIPT_KEY] as TranscriptRecord | undefined;
  if (!stored || stored.runId !== runId) return;
  const incoming = cues.map(({ id, start, end, text, speaker }) => ({ id, start, end, text, speaker }));
  const merged = mergeCues(stored.cues, incoming);
  // Keep original speech only, with a bounded session storage footprint.
  let characters = 0;
  const limited: Cue[] = [];
  for (const cue of merged) {
    characters += cue.text.length + 100;
    if (characters > 1_000_000 || limited.length >= 12000) break;
    limited.push(cue);
  }
  await chrome.storage.session.set({ [TRANSCRIPT_KEY]: { ...stored, cues: limited,
    truncated: stored.truncated || limited.length < merged.length } });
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
  if ((await summaryState()).status !== "running") await closeOffscreen();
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
    const frame = await selectPlayer(tabId, config.mode);
    run.frameId = frame.frameId;
    run.documentId = frame.documentId;
    run.playerIndex = frame.playerIndex;
    run.closedShadowPlayer = frame.closedShadowPlayer;
    run.playerHost = frame.host;
    await chrome.storage.session.set({ [TRANSCRIPT_KEY]: { runId: run.runId!, tabId, pageUrl: tab.url,
      frameId: frame.frameId, documentId: frame.documentId, cues: [], truncated: false } satisfies TranscriptRecord }).catch(() => {});
    if (frame.fallbackReason) {
      run.prefetchFailure = frame.fallbackReason;
      if (/(^|\.)dailymotion\.com$/i.test(new URL(tab.url).hostname)) run.playerType = "Dailymotion";
    }
    await publish(run);
    const target = frame.documentId ? { tabId, documentIds: [frame.documentId] } : { tabId, frameIds: [frame.frameId] };
    await chrome.scripting.executeScript({ target, files: ["content.js"] });
    await sendTab(tabId, { target: "content", op: "setup", run, config: frame.fallbackReason ? { ...config, mode: "live" } : config }, frame.frameId);
    await ensureOffscreen();
    const media = { id: `tab:${tabId}`, title: tab.title ?? "", sourceLanguage: config.sourceLanguage };
    if (config.mode !== "live" && !frame.fallbackReason) {
      const [found] = await chrome.scripting.executeScript({
        target, world: frame.closedShadowPlayer ? "ISOLATED" : "MAIN", func: discoverVideo,
        args: [config.sourceLanguage, config.mode !== "audio", frame.playerIndex, Boolean(frame.closedShadowPlayer)]
      });
      const discovery = found?.result as VideoDiscovery | undefined;
      if (discovery) run.playerType = discovery.playerType === "HTML5" && /(^|\.)dailymotion\.com$/i.test(new URL(tab.url).hostname) ?
        "Dailymotion" : discovery.playerType;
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

async function capturedTranscript(tab: chrome.tabs.Tab, run: RunState): Promise<{ record: TranscriptRecord; transcript: SummaryTranscript } | undefined> {
  const record = (await chrome.storage.session.get(TRANSCRIPT_KEY))[TRANSCRIPT_KEY] as TranscriptRecord | undefined;
  if (!record || record.runId !== run.runId || record.tabId !== tab.id || record.pageUrl !== tab.url) return;
  const frames = await chrome.webNavigation.getAllFrames({ tabId: record.tabId });
  if (!frames?.some(frame => frame.frameId === record.frameId && (!record.documentId || frame.documentId === record.documentId))) return;
  const vod = run.sourceKind?.startsWith("vod-");
  // VOD already retains the original text in its full cue history. Only live
  // input needs a separate transcript because the UI history is limited to 200 cues.
  const cues = vod ? run.history.map(({ id, start, end, text }) => ({ id, start, end, text })) : record.cues;
  return { record, transcript: { cues, complete: false,
    warnings: ["Only the transcript processed by the translation session is included.",
      ...(run.sourceKind === "live-audio" ? ["Timestamps are relative to the start of audio capture."] : []),
      ...(record.truncated ? ["The captured transcript reached its session storage limit."] : [])] } };
}

async function startSummary(tabId: number, expectedVideoId?: string): Promise<SummaryState> {
  if (!Number.isInteger(tabId)) throw new Error("Choose a video tab first");
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url || !/^https?:\/\//i.test(tab.url)) throw new Error("Open a regular video webpage first");
  if (expectedVideoId && youtubeVideoId(tab.url) !== expectedVideoId) throw new Error("Video page changed");
  if ((await summaryState()).status === "running") throw new Error("A summary is already running");
  const config = normalizeConfig((await chrome.storage.local.get(CONFIG_KEY))[CONFIG_KEY]);
  const apiKey = String((await chrome.storage.session.get(KEY_KEY))[KEY_KEY] ?? "").trim();
  const summary: SummaryState = { ...emptySummary(), id: crypto.randomUUID(), tabId, title: tab.title ?? "",
    pageUrl: tab.url, status: "running", startedAt: Date.now(), message: "Checking available subtitle tracks…" };
  await publishSummary(summary);
  if (youtubeVideoId(tab.url)) void chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ["youtube-summary.js"] }).catch(() => {});
  // Discovery can wait on player metadata and network requests. Do not block
  // translation events or cancellation while checking the summary's sources.
  const task = { id: summary.id!, controller: new AbortController() };
  preparingSummary = task;
  void prepareSummary(summary, tab, config, apiKey, task.controller.signal).catch(() => {}).finally(() => {
    if (preparingSummary === task) preparingSummary = undefined;
  });
  return summary;
}

async function prepareSummary(summary: SummaryState, tab: chrome.tabs.Tab, config: ReturnType<typeof normalizeConfig>, apiKey: string, signal: AbortSignal): Promise<void> {
  const tabId = summary.tabId!;
  try {
    const videoId = youtubeVideoId(tab.url!);
    const stableYouTubeVideo = Boolean(videoId);
    const run = await state();
    const cached = await capturedTranscript(tab, run);
    const matchingRun = cached && run.runId === cached.record.runId && run.status === "running" && run.sourceKind?.startsWith("vod-");
    const job: SummaryJob = { id: summary.id!, config, apiKey, media: { id: `tab:${tabId}`, title: summary.title, sourceLanguage: config.sourceLanguage },
      captured: cached?.transcript.cues.length ? cached.transcript : undefined };
    const previous = (await chrome.storage.session.get(SUMMARY_TRANSCRIPT_KEY))[SUMMARY_TRANSCRIPT_KEY] as SummaryCheckpoint | undefined;
    if (config.summaryScope === "auto" && previous?.transcript.complete && videoId && youtubeVideoId(previous.pageUrl) === videoId) {
      job.previous = previous;
    } else if (config.summaryScope === "auto" && previous?.tabId === tabId && previous.pageUrl === tab.url) {
      const frames = await chrome.webNavigation.getAllFrames({ tabId });
      if (frames?.some(frame => frame.frameId === previous.frameId && (!previous.documentId || frame.documentId === previous.documentId))) job.previous = previous;
    }
    if (config.summaryScope === "captured") {
      if (!job.captured) throw new Error("No processed transcript for this video. Start translation and wait for speech or captions first.");
      summary.frameId = cached!.record.frameId;
      summary.documentId = cached!.record.documentId;
    } else if (job.previous && stableYouTubeVideo) {
      const frames = await chrome.webNavigation.getAllFrames({ tabId });
      summary.frameId = 0;
      summary.documentId = frames?.find(frame => frame.frameId === 0)?.documentId;
    } else if (matchingRun && run.sourceKind === "vod-captions") {
      // Caption sources already resolved for playback contain the complete track.
      job.reuseRunId = run.runId!;
      summary.frameId = run.frameId;
      summary.documentId = run.documentId;
    } else {
      if (videoId && config.summaryCaptionProvider === "auto") {
        // No player startup or HLS probing is necessary for a public YouTube ID.
        // Read duration opportunistically in parallel for accurate coverage metadata.
        try {
          const [remote, metadata] = await Promise.all([
            fetchYouTubeTranscript(videoId, config.sourceLanguage, signal),
            Promise.race([chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: "ISOLATED", injectImmediately: true, func: () => {
              const video = document.querySelector<HTMLVideoElement>("video.html5-main-video") ?? document.querySelector("video");
              const ad = Boolean(document.querySelector("#movie_player.ad-showing"));
              return { duration: video && !ad && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined,
                live: !ad && video?.duration === Infinity };
            } }).then(results => results[0]).catch(() => undefined), new Promise<undefined>(resolve => setTimeout(resolve, 500))])
          ]);
          checkAbort(signal);
          if (metadata?.result?.live) throw new Error("The active YouTube player is live");
          const lastEnd = remote.cues.reduce((end, cue) => Math.max(end, cue.end), 0);
          const duration = metadata?.result?.duration;
          const durationSec = duration !== undefined && lastEnd <= duration + 5 ? duration : undefined;
          summary.title = remote.title || summary.title;
          summary.frameId = 0;
          summary.documentId = metadata?.documentId ?? (await chrome.webNavigation.getAllFrames({ tabId }))?.find(frame => frame.frameId === 0)?.documentId;
          const media: Media = { id: `https://www.youtube.com/watch?v=${videoId}`, title: summary.title, durationSec, sourceLanguage: remote.language || config.sourceLanguage };
          job.fetched = { media, provider: remote.provider, transcript: { cues: remote.cues, complete: true,
            ranges: durationSec === undefined ? undefined : [{ start: 0, end: durationSec }] } };
        } catch {
          checkAbort(signal);
          // Keyless services can be unavailable or rate-limited. Keep the
          // existing player, local bridge and audio resolution as fallback.
        }
      }
      if (!job.fetched) try {
        checkAbort(signal);
        const frame = await selectPlayer(tabId, "auto");
        summary.frameId = frame.frameId;
        summary.documentId = frame.documentId;
        if (frame.fallbackReason) throw new Error(frame.fallbackReason);
        const target = frame.documentId ? { tabId, documentIds: [frame.documentId] } : { tabId, frameIds: [frame.frameId] };
        const [found] = await chrome.scripting.executeScript({ target, world: frame.closedShadowPlayer ? "ISOLATED" : "MAIN", func: discoverVideo,
          args: [config.sourceLanguage, true, frame.playerIndex, Boolean(frame.closedShadowPlayer), true] });
        const discovery = found?.result as VideoDiscovery | undefined;
        if (!discovery) throw new Error("No accessible subtitle or audio source was found");
        await manifestUpdates;
        const observed = (observedManifests.get(tabId) ?? []).filter(item => item.frameId === frame.frameId &&
          (!item.documentId || !frame.documentId || item.documentId === frame.documentId)).map(item => item.url);
        discovery.manifestUrls = [...new Set([...(discovery.manifestUrls ?? []), ...observed])].slice(0, 20);
        job.discovery = discovery;
        if (job.previous && (job.previous.frameId !== frame.frameId || job.previous.documentId !== frame.documentId ||
          job.previous.media.id !== discovery.url || Math.abs((job.previous.media.durationSec ?? 0) - discovery.duration) > 0.5)) job.previous = undefined;
        if (cached && (cached.record.frameId !== frame.frameId || cached.record.documentId !== frame.documentId)) job.captured = undefined;
        if (matchingRun && run.frameId === frame.frameId && run.documentId === frame.documentId && run.playerIndex === frame.playerIndex)
          job.reuseRunId = run.runId!;
      } catch (error) {
        if (!stableYouTubeVideo) job.previous = undefined;
        if (!job.captured && !job.previous) throw new Error(`${reason(error)}. For a live or hidden media source, start translation and summarize the processed transcript.`);
        if (job.captured) job.captured = { ...job.captured, warnings: [...(job.captured.warnings ?? []), "Full video source could not be accessed."] };
        if (job.previous) {
          summary.frameId = job.previous.frameId;
          summary.documentId = job.previous.documentId;
        }
      }
    }
    checkAbort(signal);
    await enqueue(async () => {
      const current = await summaryState();
      if (current.id !== summary.id || current.status !== "running") return;
      const currentTab = await chrome.tabs.get(tabId);
      if (currentTab.url !== tab.url && (!videoId || youtubeVideoId(currentTab.url ?? "") !== videoId)) throw new Error("Video page changed");
      if (summary.documentId) {
        const frames = await chrome.webNavigation.getAllFrames({ tabId });
        if (!frames?.some(frame => frame.frameId === summary.frameId && frame.documentId === summary.documentId)) throw new Error("Video frame changed");
      }
      await publishSummary(summary);
      await ensureOffscreen();
      const response = await chrome.runtime.sendMessage({ target: "offscreen", op: "start-summary", job }) as Result;
      if (!response?.ok) throw new Error(response && !response.ok ? response.error : "Summary processor did not start");
    });
  } catch (error) {
    await enqueue(async () => {
      const current = await summaryState();
      if (current.id !== summary.id || current.status !== "running") return;
      const failed: SummaryState = { ...summary, status: "error", message: reason(error).replace(/https?:\/\/[^\s"']+/gi, "media URL") };
      await publishSummary(failed);
      if (!isActive(await state())) await closeOffscreen();
    });
  }
}

async function cancelSummary(message = "Summary cancelled"): Promise<SummaryState> {
  const summary = await summaryState();
  if (summary.status !== "running") return summary;
  if (preparingSummary && preparingSummary.id === summary.id) preparingSummary.controller.abort();
  const next: SummaryState = { ...summary, status: "cancelled", message };
  await publishSummary(next);
  if (await hasOffscreen()) {
    await chrome.runtime.sendMessage({ target: "offscreen", op: "cancel-summary", id: summary.id }).catch(() => {});
    if (!isActive(await state())) await closeOffscreen();
  }
  return next;
}

async function acceptSummary(id: string, op: string, payload: { progress?: SummaryProgress; result?: VideoSummary; error?: string; text?: string; sequence?: number;
  source?: VideoSummary["source"]; sourceDetail?: string; acquired?: { media: Media; source: VideoSummary["source"]; transcript: SummaryTranscript } }): Promise<void> {
  const summary = await summaryState();
  if (summary.id !== id || summary.status !== "running") return;
  if (op === "summary-heartbeat") { await publishSummary(summary); return; }
  if (op === "summary-text" && typeof payload.text === "string") {
    if (!Number.isInteger(payload.sequence) || payload.sequence! <= (summary.textSequence ?? 0)) return;
    await publishSummary({ ...summary, partialText: payload.text.slice(0, 128_000), textSequence: payload.sequence,
      firstTextAt: payload.text.trim() ? summary.firstTextAt ?? Date.now() : summary.firstTextAt });
    return;
  }
  if (op === "summary-source" && payload.source) {
    await publishSummary({ ...summary, source: payload.source, sourceDetail: payload.sourceDetail,
      message: payload.source === "audio" ? "Preparing audio transcript…" : "Transcript ready. Preparing LLM request…" });
    return;
  }
  if (op === "summary-transcript" && payload.acquired && summary.tabId !== null && summary.pageUrl) {
    const { media, source, transcript } = payload.acquired;
    if (source !== "captured" && transcript.complete && transcript.cues.reduce((size, cue) => size + cue.text.length + 100, 0) < 1_000_000) {
      const checkpoint: SummaryCheckpoint = { tabId: summary.tabId, pageUrl: summary.pageUrl, frameId: summary.frameId,
        documentId: summary.documentId, media, source, transcript };
      await chrome.storage.session.set({ [SUMMARY_TRANSCRIPT_KEY]: checkpoint }).catch(() => {});
    }
    return;
  }
  if (op === "summary-progress" && payload.progress) {
    const progress = payload.progress;
    const labels = { transcribing: "Transcribing video audio…", summarizing: "Generating summary…", merging: "Combining summary sections…" };
    await publishSummary({ ...summary, progress, requestStartedAt: progress.waiting ? Date.now() : undefined, message: labels[progress.stage] });
    return;
  }
  if (op === "summary-complete" && payload.result) {
    await publishSummary({ ...summary, status: "complete", result: payload.result, partialText: undefined, message: "Summary ready" });
  } else if (op === "summary-failed") {
    await publishSummary({ ...summary, status: "error", message: String(payload.error || "Summary failed").replace(/https?:\/\/[^\s"']+/gi, "media URL") });
  } else return;
  if (!isActive(await state())) await closeOffscreen();
}

async function checkSummary(): Promise<SummaryState> {
  const summary = await summaryState();
  if (summary.status !== "running" || Date.now() - (summary.updatedAt ?? 0) < 75000) return summary;
  const response = await chrome.runtime.sendMessage({ target: "offscreen", op: "summary-status", id: summary.id }).catch(() => undefined) as Result<boolean> | undefined;
  if (response?.ok && response.value) return summary;
  const failed: SummaryState = { ...summary, status: "error", message: "Summary processor was interrupted. Click Summarize video to retry using any saved transcript." };
  await publishSummary(failed);
  return failed;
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
      await rememberTranscript(runId, event.cues).catch(() => {});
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
      let owner: RunState | SummaryState | undefined;
      if (run.runId === msg.runId && isActive(run)) owner = run;
      else {
        const summary = await summaryState();
        if (summary.id === msg.runId && summary.status === "running") owner = summary;
      }
      if (!owner || owner.tabId === null || owner.frameId === undefined)
        throw new Error("Video player session is no longer active");
      const resource = msg.resource as PageMediaResource;
      const url = new URL(resource?.url);
      const limit = Number(msg.limit);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || !Number.isSafeInteger(limit) || limit <= 0 || limit > 32 * 1024 * 1024)
        throw new Error("Invalid media resource request");
      const range = resource.range;
      if (range && (!Number.isSafeInteger(range.offset) || range.offset < 0 || !Number.isSafeInteger(range.length) || range.length <= 0 || range.length > limit))
        throw new Error("Invalid media byte range");
      const target = owner.documentId ? { tabId: owner.tabId, documentIds: [owner.documentId] } :
        { tabId: owner.tabId, frameIds: [owner.frameId] };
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
      if (msg.op === "summary-start") return startSummary(Number(msg.tabId));
      if (msg.op === "summary-cancel") return cancelSummary();
      if (msg.op === "summary-status") return checkSummary();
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
      if (["summary-progress", "summary-complete", "summary-failed", "summary-heartbeat", "summary-source", "summary-transcript", "summary-text"].includes(msg.op)) return acceptSummary(String(msg.id), msg.op, msg);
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
      if (["summary-page-status", "summary-page-start", "summary-page-cancel"].includes(msg.op)) {
        const videoId = youtubeVideoId(sender.tab?.url ?? sender.url ?? "");
        if (sender.frameId !== 0 || !videoId || videoId !== msg.videoId) throw new Error("Video page changed");
        if (msg.op === "summary-page-start") return startSummary(sender.tab!.id!, videoId);
        const summary = await summaryState();
        if (youtubeVideoId(summary.pageUrl ?? "") !== videoId) return emptySummary();
        if (msg.op === "summary-page-cancel") {
          if (summary.id !== msg.id) return summary;
          return cancelSummary();
        }
        return summary.status === "running" ? checkSummary() : summary;
      }
      const run = await state();
      if (run.runId !== msg.runId || run.tabId !== sender.tab?.id || (run.frameId ?? 0) !== sender.frameId ||
          (run.documentId && run.documentId !== sender.documentId)) return;
      if (msg.op === "source-changed") {
        await chrome.storage.session.remove(TRANSCRIPT_KEY);
        const previous = (await chrome.storage.session.get(SUMMARY_TRANSCRIPT_KEY))[SUMMARY_TRANSCRIPT_KEY] as SummaryCheckpoint | undefined;
        if (previous?.tabId === run.tabId && previous.frameId === run.frameId) await chrome.storage.session.remove(SUMMARY_TRANSCRIPT_KEY);
        const summary = await summaryState();
        if (summary.tabId === run.tabId && summary.frameId === run.frameId) await cancelSummary("Video source changed");
        return stopCurrent("Video source changed. Start translation again.");
      }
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

chrome.runtime.onInstalled.addListener(() => {
  // Existing tabs do not receive newly declared content scripts until their
  // next navigation. Install the idempotent panel in open YouTube pages too.
  void chrome.tabs.query({ url: ["https://www.youtube.com/*", "https://youtube.com/*", "https://m.youtube.com/*"] }).then(tabs =>
    Promise.allSettled(tabs.filter(tab => tab.id !== undefined).map(tab => chrome.scripting.executeScript({
      target: { tabId: tab.id!, frameIds: [0] }, files: ["youtube-summary.js"]
    })))).catch(() => {});
});

chrome.tabs.onRemoved.addListener(tabId => {
  updateManifests(() => { observedManifests.delete(tabId); });
  void enqueue(async () => {
    const run = await state();
    if (run.tabId === tabId) await chrome.storage.session.remove(TRANSCRIPT_KEY);
    if ((await summaryState()).tabId === tabId) await cancelSummary("Video tab closed");
    if (isActive(run) && run.tabId === tabId) await stopCurrent("Video tab closed");
  });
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
    const summary = await summaryState();
    if (summary.tabId === details.tabId && summary.frameId === details.frameId && summary.documentId && summary.documentId !== details.documentId)
      await cancelSummary("Video frame changed");
    if (run.tabId === details.tabId && run.frameId === details.frameId && run.documentId && run.documentId !== details.documentId)
      await chrome.storage.session.remove(TRANSCRIPT_KEY);
    if (isActive(run) && run.tabId === details.tabId && run.frameId === details.frameId &&
        run.documentId && run.documentId !== details.documentId) await stopCurrent("Video frame changed");
  });
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (!change.url && change.status !== "loading") return;
  void enqueue(async () => {
    const run = await state();
    if (run.tabId === tabId) await chrome.storage.session.remove(TRANSCRIPT_KEY);
    const summary = await summaryState();
    const summaryVideoId = youtubeVideoId(summary.pageUrl ?? "");
    // Seeking or changing a tracking parameter may update the URL without
    // selecting a different video. A full-page reload is still a navigation.
    const sameVideo = change.url && summaryVideoId && youtubeVideoId(change.url) === summaryVideoId && change.status !== "loading";
    if (summary.tabId === tabId && !sameVideo) await cancelSummary("Video page changed");
    if (isActive(run) && run.tabId === tabId) await stopCurrent("Video page changed");
  });
});
