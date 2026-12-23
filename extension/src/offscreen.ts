import { AsrCoordinator, NineRouterClient, TranslationCoordinator, TranslationEngine, TtsCoordinator, VideoSummarizer,
  LiveDubbingQueue, PlaybackSynchronizer, coverageAt, abortError, checkAbort, type AudioClip, type Cue,
  type LiveSession, type VodSession, type VodSource, type PcmAudio, type MediaRequest, type Media, type PipelineEvent, type Voice, type SummaryInput } from "../../src/core/index.js";
import { reason, type DemoConfig, type DemoEvent, type Result, type VideoDiscovery, type VideoClock, type VodStartResult, type SummaryJob } from "./shared.js";
import { resolveVodSource } from "./vod-source.js";
import type { PageMediaFetcher, PageMediaResult } from "./segmented-source.js";

/** Single-consumer bounded queue also unblocks promptly when capture stops. */
class Inbox<T> {
  private readonly values: T[] = [];
  private ended = false;
  private wake?: () => void;
  constructor(private readonly limit: number) {}
  push(item: T): void {
    if (this.ended) return;
    this.values.push(item);
    while (this.values.length > this.limit) this.values.shift();
    this.wake?.();
  }
  close(): void { this.ended = true; this.wake?.(); }
  async *read(signal: AbortSignal): AsyncIterable<T> {
    const onAbort = () => this.wake?.();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      while (!signal.aborted) {
        const next = this.values.shift();
        if (next !== undefined) { yield next; continue; }
        if (this.ended) return;
        await new Promise<void>(resolve => { this.wake = resolve; });
        this.wake = undefined;
      }
    } finally { signal.removeEventListener("abort", onAbort); }
  }
}

interface ActiveRun {
  id: string;
  tabId: number;
  frameId?: number;
  documentId?: string;
  controller: AbortController;
  config: DemoConfig;
  pcm: Inbox<PcmAudio>;
  captions: Inbox<Cue>;
  stream?: MediaStream;
  output?: AudioContext;
  capture?: AudioContext;
  originalGain?: GainNode;
  session?: LiveSession | VodSession;
  dubbing?: LiveDubbingQueue;
  heartbeat?: ReturnType<typeof setInterval>;
  task?: Promise<void>;
  sync?: PlaybackSynchronizer;
  clock?: VideoClock;
  clockReceivedAt?: number;
  buffering?: boolean;
  startupTargetSec?: number;
  bufferWaitSince?: number;
  lastBufferReport?: string;
  lastBufferReportAt?: number;
  lastSeekId?: number;
  lastAdvance?: number;
  decoded?: Map<string, Promise<AudioBuffer>>;
  decodedReady?: Set<string>;
  vodError?: boolean;
}

let active: ActiveRun | undefined;
let activeSummary: { id: string; controller: AbortController } | undefined;

function message(run: ActiveRun, op: string, data: Record<string, unknown> = {}): void {
  void chrome.runtime.sendMessage({ target: "background", op, runId: run.id, ...data }).catch(() => {});
}
function event(run: ActiveRun, data: DemoEvent): void { message(run, "event", { event: data }); }

function voice(id: string): Voice {
  return id === "default" || !id ? { id: "default", useProviderDefault: true } : { id };
}

async function playClip(ctx: AudioContext, clip: AudioClip, offset: number, rate: number, signal: AbortSignal,
  onStart: () => void, prepared?: Promise<AudioBuffer>): Promise<void> {
  checkAbort(signal);
  const decoded = await (prepared ?? ctx.decodeAudioData(new Uint8Array(clip.bytes).buffer));
  checkAbort(signal);
  if (ctx.state === "suspended") await ctx.resume();
  checkAbort(signal);
  if (offset >= decoded.duration) return;
  await new Promise<void>((resolve, reject) => {
    const source = ctx.createBufferSource();
    source.buffer = decoded;
    source.playbackRate.value = rate;
    source.connect(ctx.destination);
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      source.disconnect();
      if (error) reject(error); else resolve();
    };
    const onAbort = () => { try { source.stop(); } catch {} finish(abortError()); };
    source.onended = () => finish();
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    else {
      source.start(0, Math.max(0, offset));
      onStart();
    }
  });
}

async function tabAudio(run: ActiveRun, streamId: string): Promise<void> {
  const constraints = { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } } as MediaTrackConstraints;
  const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints, video: false });
  run.stream = stream;
  if (!stream.getAudioTracks().length) throw new Error("The selected tab has no audio track");
  const out = new AudioContext();
  run.output = out;
  const source = out.createMediaStreamSource(stream);
  const gain = out.createGain();
  gain.gain.value = 1;
  source.connect(gain).connect(out.destination);
  run.originalGain = gain;

  const capture = new AudioContext({ sampleRate: 16000 });
  run.capture = capture;
  await capture.audioWorklet.addModule(chrome.runtime.getURL("pcm-worklet.js"));
  const pcm = new AudioWorkletNode(capture, "transvideo-pcm", {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1]
  });
  const muted = capture.createGain();
  muted.gain.value = 0;
  capture.createMediaStreamSource(stream).connect(pcm).connect(muted).connect(capture.destination);
  event(run, { type: "capture", startedAt: Date.now() });
  let samplesSeen = 0;
  pcm.port.onmessage = (incoming: MessageEvent<Float32Array>) => {
    if (run.controller.signal.aborted) return;
    const samples = incoming.data;
    if (!(samples instanceof Float32Array) || !samples.length) return;
    run.pcm.push({ samples, sampleRate: capture.sampleRate, startSec: samplesSeen / capture.sampleRate });
    samplesSeen += samples.length;
  };
  stream.getAudioTracks().forEach(track => track.addEventListener("ended", () => run.pcm.close(), { once: true }));
  await Promise.all([out.resume(), capture.resume()]);
}

async function cleanup(run: ActiveRun): Promise<void> {
  run.controller.abort();
  run.sync?.dispose();
  run.session?.stop();
  run.pcm.close();
  run.captions.close();
  run.dubbing?.clear();
  if (run.heartbeat !== undefined) clearInterval(run.heartbeat);
  for (const track of run.stream?.getTracks() ?? []) track.stop();
  await Promise.all([run.output, run.capture].map(ctx => ctx && ctx.state !== "closed" ? ctx.close().catch(() => {}) : undefined));
}

async function stopRun(runId?: string): Promise<void> {
  const run = active;
  if (!run || (runId && run.id !== runId)) return;
  active = undefined;
  await cleanup(run);
  await run.task?.catch(() => {});
}

async function startRun(msg: { runId: string; tabId: number; frameId?: number; documentId?: string; config: DemoConfig; apiKey: string; streamId?: string; media: Media; sourceKind: "live-audio" | "live-captions" }): Promise<void> {
  await stopRun();
  const { config } = msg;
  const run: ActiveRun = { id: msg.runId, tabId: msg.tabId, frameId: msg.frameId, documentId: msg.documentId, config, controller: new AbortController(), pcm: new Inbox(60), captions: new Inbox(60) };
  active = run;
  try {
    // Consume the short-lived tab capture identifier immediately.
    if (msg.sourceKind === "live-audio") {
      if (!msg.streamId) throw new Error("Missing tab audio stream");
      await tabAudio(run, msg.streamId);
    }
    const router = await new NineRouterClient({
      baseUrl: config.endpoint, apiKey: msg.apiKey || undefined, sttModel: config.sttModel || undefined,
      llmModel: config.llmModel || undefined, ttsModel: config.ttsModel || undefined, sttTimestamps: "auto"
    }).createProviders({ stt: msg.sourceKind === "live-audio", llm: true, tts: config.dubbing }, run.controller.signal);
    const media = { ...msg.media, sourceLanguage: config.sourceLanguage };
    const request: MediaRequest = msg.sourceKind === "live-audio"
      ? { media, live: true, source: { kind: "live-audio", media, frames: signal => run.pcm.read(signal) } }
      : { media, live: true, source: { kind: "live-captions", media, cues: signal => run.captions.read(signal) } };
    const liveDecoded = new Map<AudioClip, Promise<AudioBuffer>>();
    if (config.dubbing) {
      const output = run.output ?? new AudioContext();
      run.output = output;
      run.dubbing = new LiveDubbingQueue({
        setOriginalGain(gain) {
          if (run.originalGain && run.output?.state !== "closed") {
            run.originalGain.gain.setTargetAtTime(gain, run.output!.currentTime, 0.025);
          } else message(run, "duck", { gain });
        },
        async playAudio(clip, offset, rate, signal) {
          const prepared = liveDecoded.get(clip);
          liveDecoded.delete(clip);
          let played = false;
          await playClip(output, clip, offset, rate, signal, () => {
            played = true;
            event(run, { type: "playback", status: "started", voice: clip.voice });
          }, prepared);
          if (played && !signal.aborted) event(run, { type: "playback", status: "finished", voice: clip.voice });
        }
      }, 5, 10000, 0.2, () => event(run, { type: "dropped", reason: "Skipped stale dubbing audio" }));
    }
    const engine = new TranslationEngine({
      asr: new AsrCoordinator(router.asr ? [router.asr] : []),
      translation: new TranslationCoordinator(router.translation ? [router.translation] : []),
      tts: new TtsCoordinator(router.tts ? [router.tts] : [])
    });
    const emit = (e: PipelineEvent) => {
      if (active !== run || run.controller.signal.aborted) return;
      if (e.type === "transcript") event(run, { type: "transcript", cues: e.cues });
      else if (e.type === "cues") event(run, { type: "cues", cues: e.cues });
      else if (e.type === "timing") event(run, { type: "timing", timing: e });
      else if (e.type === "audio") {
        if (run.output) {
          for (const clip of e.clips) {
            const decoded = run.output.decodeAudioData(new Uint8Array(clip.bytes).buffer);
            decoded.catch(() => {});
            liveDecoded.set(clip, decoded);
            while (liveDecoded.size > 16) liveDecoded.delete(liveDecoded.keys().next().value!);
          }
        }
        run.dubbing?.enqueue(e.clips);
      }
      else if (e.type === "warning") event(run, { type: "warning", message: `${e.stage}: ${e.message}` });
      else if (e.type === "dropped") event(run, { type: "dropped", reason: e.reason });
      else if (e.type === "voice-changed") { liveDecoded.clear(); run.dubbing?.clear(); }
    };
    const session = await engine.open(request, {
      sourceLanguage: config.sourceLanguage, targetLanguage: config.targetLanguage, style: config.style,
      systemPrompt: config.systemPrompt || undefined, dubbing: config.dubbing, voice: voice(config.voiceId), cache: false,
      coherentDialogue: true, contextBudget: config.contextBudget,
      liveVad: { maxChunkSec: config.chunkSec, pauseSec: config.vadPauseSec }
    }, emit, run.controller.signal);
    if (session.kind !== "live") throw new Error("Expected a live session");
    run.session = session;
    event(run, { type: "models", models: router.models });
    run.heartbeat = setInterval(() => message(run, "heartbeat"), 20000);
    run.task = session.run(run.controller.signal).then(async () => {
      if (active !== run) return;
      active = undefined;
      await cleanup(run);
      message(run, "finished");
    }, async error => {
      if (active !== run) return;
      active = undefined;
      await cleanup(run);
      message(run, "finished", { error: reason(error) });
    });
  } catch (error) {
    if (active === run) active = undefined;
    await cleanup(run);
    throw error;
  }
}

function clipKey(clip: AudioClip): string { return JSON.stringify([clip.id, clip.voice, clip.provider]); }

function failVod(run: ActiveRun, error: unknown): void {
  if (active !== run || run.controller.signal.aborted || run.vodError) return;
  run.vodError = true;
  event(run, { type: "warning", message: reason(error) });
  message(run, "finished", { error: reason(error) });
}

function prepareAudio(run: ActiveRun, clips: AudioClip[]): void {
  if (!run.output || !run.decoded || !run.decodedReady) return;
  for (const clip of clips) {
    const key = clipKey(clip);
    if (run.decoded.has(key)) continue;
    const prepared = run.output.decodeAudioData(new Uint8Array(clip.bytes).buffer);
    run.decoded.set(key, prepared);
    void prepared.then(() => {
      if (run.decoded?.get(key) !== prepared || run.controller.signal.aborted) return;
      run.decodedReady?.add(key);
      updateVod(run);
    }, error => failVod(run, error));
  }
}

function updateVod(run: ActiveRun): void {
  if (active !== run || run.controller.signal.aborted || run.vodError ||
      run.session?.kind !== "vod" || !run.clock || !run.sync) return;
  const snap = run.session.snapshot();
  const clock = run.clock;
  const time = Math.min(snap.durationSec, Math.max(0, clock.timeSec));
  const keys = new Set(snap.clips.map(clipKey));
  for (const key of run.decoded?.keys() ?? []) if (!keys.has(key)) {
    run.decoded?.delete(key);
    run.decodedReady?.delete(key);
  }
  const ranges = snap.readyRanges.filter(range => !snap.dubbing ||
    snap.clips.filter(clip => clip.start < range.end && clip.end > range.start)
      .every(clip => run.decodedReady?.has(clipKey(clip))));
  const ahead = Math.max(0, coverageAt(ranges, time) - time);
  const remaining = Math.max(0, snap.durationSec - time);
  const rate = Math.max(0.25, clock.playbackRate || 1);
  const resumeTarget = Math.max(3, Math.min(run.startupTargetSec ?? 8, 4));
  const threshold = Math.min(remaining, (run.buffering ? resumeTarget : Math.min(2.25, resumeTarget - 0.5)) * rate);
  const hold = clock.seeking || ahead + 0.015 < threshold;
  const changed = run.buffering !== hold;
  run.buffering = hold;
  if (hold) {
    run.bufferWaitSince ??= Date.now();
    if (Date.now() - run.bufferWaitSince >= 60000) {
      failVod(run, new Error("Synchronized buffer timed out. Check 9router, or retry with a different voice or subtitles only."));
      return;
    }
  } else run.bufferWaitSince = undefined;
  const key = JSON.stringify([hold, ranges, Math.floor(time * 2)]);
  if (changed || (key !== run.lastBufferReport && Date.now() - (run.lastBufferReportAt ?? 0) >= 350)) {
    run.lastBufferReport = key;
    run.lastBufferReportAt = Date.now();
    event(run, { type: "buffer", buffering: hold, ranges, aheadSec: ahead, positionSec: time });
  }
  run.sync.update({ ...snap, readyRanges: ranges }, { ...clock, timeSec: time, paused: clock.paused || hold });
}

function advanceVod(run: ActiveRun, seek = false): void {
  if (run.session?.kind !== "vod" || !run.clock || run.vodError || run.controller.signal.aborted) return;
  run.lastAdvance = Date.now();
  const session = run.session;
  const task = seek ? session.seek(run.clock.timeSec) : session.advanceTo(run.clock.timeSec);
  run.task = task.then(() => updateVod(run), error => failVod(run, error));
}

function clockVod(run: ActiveRun, clock: VideoClock): void {
  if (run.session?.kind !== "vod" || !Number.isFinite(clock.timeSec) || clock.timeSec < 0 || !Number.isFinite(clock.playbackRate)) return;
  const previous = run.clock;
  run.clock = clock;
  run.clockReceivedAt = performance.now();
  if (clock.seekId !== run.lastSeekId || (previous && Math.abs(clock.timeSec - previous.timeSec) > 2.5)) {
    run.lastSeekId = clock.seekId;
    run.buffering = true;
    // Stop the obsolete voice immediately, before awaiting source/AI work.
    run.sync?.update(run.session.snapshot(), { ...clock, seeking: true });
    advanceVod(run, true);
  } else if (Date.now() - (run.lastAdvance ?? 0) >= 700) advanceVod(run);
  updateVod(run);
}

function pageMediaFetcher(id: string): PageMediaFetcher {
  return async (resource, limit, signal) => {
    checkAbort(signal);
    const response = await new Promise<Result<PageMediaResult>>((resolve, reject) => {
      const abort = () => reject(signal.reason ?? abortError());
      signal.addEventListener("abort", abort, { once: true });
      void chrome.runtime.sendMessage({ target: "background", op: "read-player-media", runId: id, resource, limit })
        .then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
    checkAbort(signal);
    if (!response?.ok) throw new Error(response && !response.ok ? response.error : "Player media request failed");
    if (!response.value || "error" in response.value) throw new Error(response.value?.error ?? "Player returned no media data");
    const binary = atob(response.value.data);
    if (binary.length > limit) throw new Error("Media resource exceeds size limit");
    const data = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
    return { data, url: response.value.url };
  };
}

async function summarizeVideo(job: SummaryJob, signal: AbortSignal) {
  const { config } = job;
  const reusable = active && active.id === job.reuseRunId && active.session?.kind === "vod" ? active.session : undefined;
  let source: VodSource | undefined;
  let failure: string | undefined;
  let protocol: string | undefined;
  const previous = job.previous;
  if (config.summaryScope === "auto" && !job.fetched) {
    if (reusable?.source.kind === "captions") source = reusable.source;
    else if (job.discovery) {
      try {
        source = await resolveVodSource(job.discovery, { ...config, mode: "auto" }, job.media,
          signal, detected => { protocol = detected; }, pageMediaFetcher(job.id), { preferHlsCaptions: true, allowOtherCaptionLanguages: true });
      } catch (error) {
        checkAbort(signal);
        failure = reason(error).replace(/https?:\/\/[^\s"']+/gi, "media URL").slice(0, 240);
      }
    }
  }
  let input: SummaryInput;
  const reusePrevious = previous && (!source || (source.kind === "vod-audio" && previous.media.id === source.media.id &&
    Math.abs((previous.media.durationSec ?? 0) - source.media.durationSec) < 0.25));
  if (job.fetched) {
    input = { media: job.fetched.media, transcript: job.fetched.transcript, sourceKind: "captions" };
  } else if (reusePrevious) {
    input = { media: previous.media, transcript: previous.transcript, sourceKind: previous.source };
  } else if (source) {
    const snapshot = source.kind === "vod-audio" && reusable?.source.kind === "vod-audio" &&
      reusable.source.media.id === source.media.id && Math.abs(reusable.source.media.durationSec - source.media.durationSec) < 0.25 ?
      reusable.snapshot() : undefined;
    input = { source, prepared: snapshot ? { cues: snapshot.cues, ranges: snapshot.readyRanges } : undefined };
  } else {
    if (!job.captured?.cues.length) throw new Error(`${failure ?? "No full subtitle or audio source is available"}. Start translation and summarize the processed transcript.`);
    input = { media: job.media, transcript: { ...job.captured, warnings: [...(job.captured.warnings ?? []),
      ...(config.summaryScope === "auto" ? [failure || "Full video source is unavailable; only processed speech is summarized."] : [])] } };
  }
  const sourceKind = "source" in input ? input.source.kind === "captions" ? "captions" : "audio" : input.sourceKind ?? "captured";
  const sourceDetail = job.fetched ? `${job.fetched.provider}${job.fetched.media.sourceLanguage ? ` (${job.fetched.media.sourceLanguage})` : ""}` : reusePrevious ? "Saved full transcript" : sourceKind === "audio" ?
    `No readable full subtitles · ${protocol ?? "Audio / STT"}` : protocol ?? (sourceKind === "captions" ? "Available subtitle track" : "Processed transcript");
  await chrome.runtime.sendMessage({ target: "background", op: "summary-source", id: job.id, source: sourceKind, sourceDetail }).catch(() => {});
  const router = await new NineRouterClient({ baseUrl: config.endpoint, apiKey: job.apiKey || undefined,
    sttModel: config.sttModel || undefined, llmModel: config.summaryModel || config.llmModel || undefined,
    sttTimestamps: "auto", timeoutMs: 60000 }).createProviders({ stt: "source" in input && input.source.kind === "vod-audio", llm: true, tts: false }, signal);
  if (!router.summary) throw new Error("No summary LLM model is configured");
  const summarizer = new VideoSummarizer(router.summary, router.asr ? new AsrCoordinator([router.asr]) : undefined);
  let latestPreview = "", lastPreview = "", lastPreviewAt = 0, textSequence = 0;
  const publishPreview = async (text: string) => {
    lastPreview = text;
    lastPreviewAt = Date.now();
    await chrome.runtime.sendMessage({ target: "background", op: "summary-text", id: job.id, sequence: ++textSequence, text: text.slice(0, 128_000) }).catch(() => {});
  };
  try {
    return await summarizer.summarize(input, { language: config.targetLanguage, prompt: config.summaryPrompt, sourceLanguage: config.sourceLanguage,
      onText: text => {
        if (signal.aborted) return;
        latestPreview = text;
        if (text === lastPreview) return;
        // The first token is sent immediately. Rate-limit later snapshots so
        // streaming doesn't overwhelm session storage or playback.
        if (lastPreview && text && Date.now() - lastPreviewAt < 200) return;
        void publishPreview(text);
      },
      onTranscript: async acquired => { await chrome.runtime.sendMessage({ target: "background", op: "summary-transcript", id: job.id, acquired }).catch(() => {}); } }, signal,
      progress => { void chrome.runtime.sendMessage({ target: "background", op: "summary-progress", id: job.id, progress }).catch(() => {}); });
  } catch (error) {
    // Flush the latest text even if the last chunk arrived within the
    // throttling interval. The background will then mark this draft incomplete.
    if (!signal.aborted && latestPreview.trim()) await publishPreview(latestPreview);
    throw error;
  }
}

function startSummaryJob(job: SummaryJob): void {
  activeSummary?.controller.abort();
  const task = { id: job.id, controller: new AbortController() };
  activeSummary = task;
  const heartbeat = setInterval(() => { void chrome.runtime.sendMessage({ target: "background", op: "summary-heartbeat", id: task.id }).catch(() => {}); }, 20000);
  void (async () => {
    try {
      const result = await summarizeVideo(job, task.controller.signal);
      result.warnings = result.warnings.map(warning => warning.replace(/https?:\/\/[^\s"']+/gi, "media URL"));
      if (!task.controller.signal.aborted) {
        const response = await chrome.runtime.sendMessage({ target: "background", op: "summary-complete", id: task.id, result }) as Result;
        if (!response?.ok) throw new Error(response && !response.ok ? response.error : "Summary result could not be saved");
      }
    } catch (error) {
      if (!task.controller.signal.aborted) await chrome.runtime.sendMessage({ target: "background", op: "summary-failed", id: task.id, error: reason(error) }).catch(() => {});
    } finally {
      clearInterval(heartbeat);
      if (activeSummary === task) activeSummary = undefined;
    }
  })();
}

async function startVodRun(msg: { runId: string; tabId: number; frameId?: number; documentId?: string; config: DemoConfig; apiKey: string; media: Media;
  discovery: VideoDiscovery }): Promise<VodStartResult> {
  await stopRun();
  const config = msg.config;
  const run: ActiveRun = { id: msg.runId, tabId: msg.tabId, frameId: msg.frameId, documentId: msg.documentId, config, controller: new AbortController(),
    pcm: new Inbox(60), captions: new Inbox(60), buffering: true, decoded: new Map(), decodedReady: new Set() };
  active = run;
  try {
    const pageFetch = pageMediaFetcher(run.id);
    let source: VodSource | undefined;
    let protocol: string | undefined;
    let failure: string | undefined;
    try {
      source = await resolveVodSource(msg.discovery, config, msg.media, run.controller.signal,
        detected => { protocol = detected; }, pageFetch);
    } catch (error) {
      if (config.mode !== "auto" || run.controller.signal.aborted) throw error;
      failure = reason(error).replace(/https?:\/\/[^\s"']+/gi, "media URL").slice(0, 240);
    }
    if (!source) {
      active = undefined;
      await cleanup(run);
      return { failure: failure ?? (config.mode === "captions" ? "No complete caption track is available" :
        "No usable caption track, media manifest or direct audio source was found") };
    }
    run.startupTargetSec = source.kind === "vod-audio" ? 6 : 8;
    const router = await new NineRouterClient({ baseUrl: config.endpoint, apiKey: msg.apiKey || undefined,
      sttModel: config.sttModel || undefined, llmModel: config.llmModel || undefined, ttsModel: config.ttsModel || undefined,
      sttTimestamps: "auto", timeoutMs: 25000 }).createProviders({ stt: source.kind === "vod-audio", llm: true, tts: config.dubbing }, run.controller.signal);
    // Use shorter timestamp anchors with a text-only STT provider.
    const asr = router.asr;
    const speechProvider = asr && asr.maxAudioSec ? { id: asr.id, maxAudioSec: Math.min(8, asr.maxAudioSec),
      transcribe: asr.transcribe.bind(asr) } : asr;
    const engine = new TranslationEngine({ asr: new AsrCoordinator(speechProvider ? [speechProvider] : [], undefined, 8, 2),
      translation: new TranslationCoordinator(router.translation ? [router.translation] : []),
      tts: new TtsCoordinator(router.tts ? [router.tts] : [], 2) });
    if (config.dubbing) run.output = new AudioContext();
    run.sync = new PlaybackSynchronizer({
      setBuffering() { /* The startup/rebuffer thresholds above control the visible video. */ },
      setOriginalGain(gain) { message(run, "duck", { gain }); },
      async playAudio(clip, offset, rate, signal) {
        if (!run.output) return;
        let started = false;
        const initialTime = run.clock?.timeSec;
        try {
          await playClip(run.output, clip, offset, rate, signal, () => {
            started = true;
            const entry = run.session?.kind === "vod" ? run.session.snapshot().timeline.find(item => item.clip.id === clip.id) : undefined;
            const elapsedSinceClock = run.clock && !run.clock.paused
              ? Math.max(0, performance.now() - (run.clockReceivedAt ?? performance.now())) / 1000 * run.clock.playbackRate : 0;
            const actual = (run.clock?.timeSec ?? initialTime ?? clip.start) + elapsedSinceClock;
            const elapsed = actual - (entry?.start ?? clip.start);
            event(run, { type: "playback", status: "started", voice: clip.voice, cueIds: clip.cueIds,
              offsetMs: Math.round(elapsed * 1000), sourceOffsetMs: Math.round((actual - clip.start) * 1000),
              resumed: offset / (entry?.rate ?? 1) > 0.3 });
          }, run.decoded?.get(clipKey(clip)));
        } finally {
          if (started) {
            event(run, { type: "playback", status: signal.aborted ? "interrupted" : "finished", voice: clip.voice, cueIds: clip.cueIds });
          }
        }
      }
    }, 0.2, 0.15);
    const emit = (e: PipelineEvent) => {
      if (active !== run || run.controller.signal.aborted) return;
      if (e.type === "cues") event(run, { type: "cues", cues: e.cues, vod: true });
      else if (e.type === "audio") { prepareAudio(run, e.clips); updateVod(run); }
      else if (e.type === "timing") event(run, { type: "timing", timing: e });
      else if (e.type === "progress") event(run, { type: "progress", stage: e.stage });
      else if (e.type === "warning") event(run, { type: "warning", message: `${e.stage}: ${e.message}` });
      else if (e.type === "voice-changed") { run.decoded?.clear(); run.decodedReady?.clear(); run.buffering = true; updateVod(run); }
    };
    const session = await engine.open({ media: source.media, source }, { sourceLanguage: source.media.sourceLanguage || config.sourceLanguage,
      targetLanguage: config.targetLanguage, style: config.style, systemPrompt: config.systemPrompt || undefined,
      voice: voice(config.voiceId), dubbing: config.dubbing, cache: false, lookaheadSec: 45, coherentDialogue: true,
      contextBudget: config.contextBudget,
      vodOpeningSec: source.kind === "vod-audio" ? 8 : 10, vodWindowSec: 20, vodOverlapSec: 0, strictVodReady: true,
      allowSourceFallback: config.mode === "auto" }, emit, run.controller.signal);
    if (session.kind !== "vod") throw new Error("Expected a VOD source");
    run.session = session;
    run.clock = { timeSec: msg.discovery.position, paused: true, seeking: false, playbackRate: 1, seekId: 0 };
    run.lastSeekId = 0;
    event(run, { type: "models", models: router.models });
    run.heartbeat = setInterval(() => message(run, "heartbeat"), 20000);
    advanceVod(run);
    updateVod(run);
    return { sourceKind: source.kind === "captions" ? "vod-captions" : "vod-audio", protocol };
  } catch (error) {
    if (active === run) active = undefined;
    await cleanup(run);
    throw error;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.target !== "offscreen" || sender.id !== chrome.runtime.id) return;
  if (sender.tab) {
    const run = active;
    if (run && run.id === msg.runId && run.tabId === sender.tab.id && (run.frameId ?? 0) === sender.frameId &&
        (!run.documentId || run.documentId === sender.documentId)) {
      if (msg.op === "clock" && run.session?.kind === "vod") clockVod(run, msg.clock as VideoClock);
      if (msg.op === "source-changed") void stopRun(run.id);
    }
    return;
  }
  const handle = async () => {
    if (msg.op === "start") await startRun(msg);
    else if (msg.op === "start-vod") return startVodRun(msg);
    else if (msg.op === "stop") await stopRun(msg.runId);
    else if (msg.op === "start-summary") startSummaryJob(msg.job as SummaryJob);
    else if (msg.op === "cancel-summary") {
      if (activeSummary && activeSummary.id === msg.id) activeSummary.controller.abort();
    }
    else if (msg.op === "summary-status") return Boolean(activeSummary && activeSummary.id === msg.id && !activeSummary.controller.signal.aborted);
    else {
      const run = active;
      if (!run || run.id !== msg.runId) return;
      if (msg.op === "caption") run.captions.push(msg.cue as Cue);
      else if (msg.op === "voice") {
        const changed = run.session?.setVoice(voice(String(msg.voiceId ?? "default")));
        if (run.session?.kind === "vod") void Promise.resolve(changed).then(() => updateVod(run), error => failVod(run, error));
      }
    }
  };
  void handle().then(value => respond({ ok: true, value } satisfies Result), error => respond({ ok: false, error: reason(error) } satisfies Result));
  return true;
});
