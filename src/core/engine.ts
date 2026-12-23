import { LiveVad, duration } from "./audio.js";
import { groupDialogueCues, mergeCues, normalizeCues } from "./captions.js";
import { VideoTextCache, type CachedWindow } from "./cache.js";
import { AsrCoordinator, TranslationCoordinator, TtsCoordinator, planTtsBlocks, type VoiceSession } from "./coordinators.js";
import { SourceRegistry } from "./sources.js";
import { buildTranslationSystemPrompt, normalizeTranslationStyle } from "./styles.js";
import { alignCaptionWindows, planVodWindows, scheduleDub, type PlaybackSnapshot, type VodWindow } from "./timeline.js";
import { DEFAULT_OPTIONS, type AudioClip, type Cue, type EngineOptions, type EventSink,
  type LiveSource, type MediaRequest, type PcmAudio, type StoryProfile, type TranslatedCue, type Voice, type VodSource } from "./types.js";
import { checkAbort, clamp, delay, errorMessage, isAbort, linkedAbort, PriorityPool } from "./util.js";

export interface EngineDependencies {
  sources?: SourceRegistry;
  asr: AsrCoordinator;
  translation: TranslationCoordinator;
  tts: TtsCoordinator;
  cache?: VideoTextCache;
}

interface WindowState extends CachedWindow {
  clips: AudioClip[];
  ready: boolean;
}

interface RawWindow {
  cues: Cue[];
  complete: boolean;
  sourceLanguage: string;
}
type RawWindowResult = { value: RawWindow } | { error: unknown };

export interface VodSnapshot extends PlaybackSnapshot {
  mediaId: string;
  completedWindows: number;
  totalWindows: number;
  clips: AudioClip[];
}

const noop: EventSink = () => {};

function normalizeVoice(voice: Voice): Voice {
  if (!voice?.id?.trim()) throw new Error("Voice ID is required");
  return { ...voice, id: voice.id.trim(),
    providerVoices: voice.providerVoices ? { ...voice.providerVoices } : undefined };
}

function settings(options: Partial<EngineOptions>): EngineOptions {
  const result = { ...DEFAULT_OPTIONS, ...options,
    style: normalizeTranslationStyle(options.style ?? DEFAULT_OPTIONS.style),
    systemPrompt: options.systemPrompt?.trim() || undefined,
    voice: normalizeVoice(options.voice ?? DEFAULT_OPTIONS.voice) };
  if (!result.targetLanguage || !result.sourceLanguage || !Number.isFinite(result.speechRate) ||
      result.speechRate < 0.25 || result.speechRate > 4 ||
      (result.lookaheadSec !== undefined && (!Number.isFinite(result.lookaheadSec) || result.lookaheadSec <= 0))) {
    throw new Error("Invalid engine settings");
  }
  return result;
}

export class TranslationEngine {
  private readonly registry: SourceRegistry;
  constructor(private readonly deps: EngineDependencies) {
    this.registry = deps.sources ?? new SourceRegistry();
  }
  async open(request: MediaRequest, options: Partial<EngineOptions> = {},
    emit: EventSink = noop, signal = new AbortController().signal): Promise<VodSession | LiveSession> {
    const config = settings(options);
    const { source, adapter } = await this.registry.resolve(request, signal);
    emit({ type: "source", media: source.media, kind: source.kind, adapter });
    if (source.kind === "captions" || source.kind === "vod-audio") {
      return VodSession.create(source, config, this.deps, emit, signal);
    }
    return new LiveSession(source, config, this.deps, emit);
  }
}

export class VodSession {
  readonly kind = "vod";
  windows: readonly VodWindow[];
  private readonly states = new Map<number, WindowState>();
  private readonly cached = new Map<number, CachedWindow>();
  private voiceSession: VoiceSession = {};
  private readonly cacheKey: string;
  private position = 0;
  private target = 0;
  private retainingAll = false;
  private stopped = false;
  private paused = false;
  private generation = 0;
  private seekContext: TranslatedCue[] = [];
  private active?: { controller: AbortController; promise: Promise<VodSnapshot> };
  private constructor(readonly source: VodSource, readonly options: EngineOptions, private readonly deps: EngineDependencies,
    private readonly emit: EventSink, private readonly captionCues?: Cue[]) {
    const windows = planVodWindows(source.media.durationSec, options.translationMode, options);
    this.windows = options.coherentDialogue && captionCues ? alignCaptionWindows(windows, captionCues) : windows;
    this.cacheKey = JSON.stringify([source.media.id, source.media.durationSec, source.kind,
      source.media.sourceLanguage, options.sourceLanguage, options.targetLanguage,
      buildTranslationSystemPrompt(options.style, options.systemPrompt, options.coherentDialogue), options.translationMode, deps.translation.identity,
      ...(options.vodOpeningSec !== undefined || options.vodWindowSec !== undefined || options.vodOverlapSec !== undefined
        ? [options.vodOpeningSec, options.vodWindowSec, options.vodOverlapSec] : [])]);
  }
  static async create(source: VodSource, options: EngineOptions, deps: EngineDependencies,
    emit: EventSink, signal: AbortSignal): Promise<VodSession> {
    const rawCues = source.kind === "captions" ? await source.readCues(signal) : undefined;
    const cues = rawCues ? (options.coherentDialogue ? groupDialogueCues(rawCues) : normalizeCues(rawCues)) : undefined;
    checkAbort(signal);
    const session = new VodSession(source, options, deps, emit, cues);
    if (options.cache && deps.cache) {
      try {
        const entry = await deps.cache.get(session.cacheKey);
        for (const cached of entry?.windows ?? []) {
          const window = session.windows.find(w => w.start === cached.range.start && w.end === cached.range.end);
          if (window) session.cached.set(window.id, cached);
        }
      } catch (error) { emit({ type: "warning", stage: "cache", message: errorMessage(error) }); }
      checkAbort(signal);
    }
    return session;
  }
  snapshot(): VodSnapshot {
    const states = [...this.states.values()].sort((a, b) => a.range.start - b.range.start);
    const cues = mergeCues([], states.flatMap(state => state.cues));
    const clips = states.flatMap(state => state.clips).sort((a, b) => a.start - b.start);
    return { mediaId: this.source.media.id, durationSec: this.source.media.durationSec, dubbing: this.options.dubbing,
      cues, clips, timeline: this.options.strictVodReady ? scheduleDub(clips, 2, 0) : scheduleDub(clips),
      readyRanges: states.filter(state => state.ready).map(state => state.range),
      completedWindows: states.filter(state => state.ready).length, totalWindows: this.windows.length };
  }
  private lookahead(): number { return this.options.lookaheadSec ?? (this.options.translationMode === "contextual" ? 75 : 60); }
  /** Call periodically from the player clock. Work is coalesced to the newest horizon. */
  advanceTo(timeSec: number): Promise<VodSnapshot> {
    if (this.stopped) return Promise.reject(new Error("Session stopped"));
    if (!Number.isFinite(timeSec)) return Promise.reject(new Error("Invalid playback time"));
    this.position = clamp(timeSec, 0, this.source.media.durationSec);
    this.target = Math.min(this.source.media.durationSec, this.position + this.lookahead());
    this.pruneAudio();
    return this.paused ? Promise.resolve(this.snapshot()) : this.pump();
  }
  /** Explicit seek cancels the old horizon before starting work near the new position. */
  async seek(timeSec: number): Promise<VodSnapshot> {
    if (this.stopped) throw new Error("Session stopped");
    if (!Number.isFinite(timeSec)) throw new Error("Invalid seek time");
    const epoch = ++this.generation;
    this.position = clamp(timeSec, 0, this.source.media.durationSec);
    this.target = Math.min(this.source.media.durationSec, this.position + this.lookahead());
    if (this.source.kind === "vod-audio") {
      const relevant = [...this.states.values(), ...this.cached.values()].filter(state => state.range.start < this.position)
        .flatMap(state => state.cues).filter(cue => cue.start < this.position).sort((a, b) => a.start - b.start);
      this.seekContext = [...new Map(relevant.map(cue => [cue.id, cue])).values()]
        .slice(this.options.contextBudget === "compact" ? -6 : -14);
      const first = this.windows.findIndex(window => window.end > this.position);
      if (first >= 0) {
        const step = this.options.vodWindowSec ?? (this.options.translationMode === "contextual" ? 100 : 26);
        const overlap = this.options.vodOverlapSec ?? 1.5;
        const after: VodWindow[] = [];
        let start = this.position;
        while (start < this.source.media.durationSec) {
          const end = Math.min(this.source.media.durationSec, start + step);
          after.push({ id: first + after.length, start, end, readStart: Math.max(0, start - overlap),
            readEnd: Math.min(this.source.media.durationSec, end + overlap) });
          start = end;
        }
        this.windows = [...this.windows.slice(0, first), ...after];
        for (const id of this.states.keys()) if (id >= first) this.states.delete(id);
        for (const id of this.cached.keys()) if (id >= first) this.cached.delete(id);
      }
    }
    this.active?.controller.abort();
    await this.active?.promise.catch(error => { if (!isAbort(error)) this.emit({ type: "warning", stage: "seek", message: errorMessage(error) }); });
    if (epoch !== this.generation || this.paused || this.stopped) return this.snapshot();
    this.pruneAudio();
    return this.pump();
  }
  /** Switch only the synthesized audio, retaining already translated cue text. */
  async setVoice(voice: Voice): Promise<VodSnapshot> {
    if (this.stopped) throw new Error("Session stopped");
    const next = normalizeVoice(voice);
    if (JSON.stringify(next) === JSON.stringify(this.options.voice)) return this.active?.promise ?? this.snapshot();
    this.options.voice = next;
    this.voiceSession = {};
    if (!this.options.dubbing) {
      this.emit({ type: "voice-changed", voice: next });
      return this.snapshot();
    }
    const epoch = ++this.generation;
    const previous = this.active;
    previous?.controller.abort();
    for (const state of this.states.values()) {
      state.clips = [];
      state.ready = false;
    }
    this.emit({ type: "voice-changed", voice: next });
    await previous?.promise.catch(error => {
      if (!isAbort(error)) this.emit({ type: "warning", stage: "tts", message: errorMessage(error) });
    });
    if (epoch !== this.generation || this.paused || this.stopped) return this.snapshot();
    return this.pump();
  }
  pause(): void {
    this.paused = true;
    this.generation++;
    this.active?.controller.abort();
    this.emit({ type: "state", state: "paused" });
  }
  async resume(): Promise<VodSnapshot> {
    if (this.stopped) throw new Error("Session stopped");
    await this.active?.promise.catch(error => { if (!isAbort(error)) this.emit({ type: "warning", stage: "resume", message: errorMessage(error) }); });
    this.paused = false;
    return this.advanceTo(this.position);
  }
  /** Batch export keeps all TTS clips, unlike the rolling playback buffer. */
  async processAll(): Promise<VodSnapshot> {
    if (this.stopped) throw new Error("Session stopped");
    this.retainingAll = true;
    this.paused = false;
    this.position = 0;
    this.target = this.source.media.durationSec;
    if (this.active?.controller.signal.aborted) await this.active.promise.catch(() => {});
    return this.pump();
  }
  stop(): void {
    this.stopped = true;
    this.generation++;
    this.active?.controller.abort();
    this.emit({ type: "state", state: "stopped" });
  }
  private pruneAudio(): void {
    if (this.retainingAll || !this.options.dubbing) return;
    for (const state of this.states.values()) {
      if (state.clips.length && state.range.end < this.position - 180) {
        state.clips = [];
        state.ready = false;
      }
    }
  }
  private pump(): Promise<VodSnapshot> {
    if (this.active) return this.active.promise;
    const controller = new AbortController();
    const epoch = this.generation;
    const promise = Promise.resolve().then(async () => {
      this.emit({ type: "state", state: "running" });
      const scope = linkedAbort(controller.signal);
      const signal = scope.controller.signal;
      type CommitResult = { error: unknown } | { error?: undefined };
      const pending: { id: number; result: Promise<CommitResult> }[] = [];
      let rawAhead: { id: number; result: Promise<RawWindowResult> } | undefined;
      let commitTail: Promise<CommitResult> = Promise.resolve({});
      let firstCommitted = false;
      const commitOldest = async () => {
        const job = pending.shift()!;
        const result = await job.result;
        checkAbort(signal);
        if (result.error !== undefined) throw result.error;
      };
      try {
        while (!signal.aborted && epoch === this.generation && !this.paused && !this.stopped) {
          const activeCaptionStart = this.captionCues?.reduce((start, cue) =>
            cue.start < this.position && cue.end > this.position ? Math.min(start, cue.start) : start, this.position);
          const from = this.retainingAll ? 0 : activeCaptionStart ?? Math.max(0, this.position - 1.5);
          const window = this.windows.find(w => w.end > from && w.start < this.target &&
            !this.states.get(w.id)?.ready && !pending.some(job => job.id === w.id));
          if (!window) {
            if (!pending.length) break;
            await commitOldest();
            continue;
          }
          let raw: RawWindow | undefined;
          if (this.source.kind === "vod-audio" && this.options.strictVodReady &&
              !this.states.has(window.id) && !this.cached.has(window.id)) {
            if (rawAhead?.id === window.id) {
              const result = await rawAhead.result;
              rawAhead = undefined;
              if ("error" in result) throw result.error;
              raw = result.value;
            } else {
              if (rawAhead) { await rawAhead.result; rawAhead = undefined; }
              raw = await this.readAudioWindow(window, signal);
            }
            const next = this.windows.find(w => w.id > window.id && w.start < this.target &&
              !this.states.has(w.id) && !this.cached.has(w.id));
            if (next) {
              // Read and recognize the next audio range while translating and
              // synthesizing the current one. Translation context remains ordered.
              rawAhead = { id: next.id, result: this.readAudioWindow(next, signal)
                .then(value => ({ value }), error => ({ error })) };
            }
          }
          const state = await this.prepareWindow(window, signal, raw,
            rawAhead?.id === window.id + 1 ? rawAhead.result : undefined);
          if (this.options.strictVodReady && pending.length && !firstCommitted) await commitOldest();
          this.emit({ type: "progress", stage: "tts", range: state.range });
          const options = { ...this.options };
          const synthesis = (async () => {
            const expected = options.strictVodReady && options.dubbing ? planTtsBlocks(state.cues, options) : [];
            for (let attempt = 0; ; attempt++) {
              const clips = await this.deps.tts.synthesize(state.cues, options, this.voiceSession, signal, this.emit);
              if (expected.every(block => clips.some(clip => clip.id === block.id))) return clips;
              if (attempt >= 2) throw new Error("Voice is missing for a prepared VOD cue after retries");
              // Successful blocks are in the TTS cache; only failed blocks require
              // another provider request. Keep the video gate closed until ready.
              await delay(attempt === 0 ? 1500 : 4500, signal);
            }
          })().then(clips => ({ clips }), error => ({ error }));
          // Commit as soon as this window's voice is ready, even if the next window
          // is still waiting on ASR or translation.
          const result = commitTail.then(async previous => {
            const audio = await synthesis;
            checkAbort(signal);
            if (previous.error !== undefined) return previous;
            if ("error" in audio) throw audio.error;
            this.states.set(window.id, { ...state, clips: audio.clips, ready: true });
            firstCommitted = true;
            this.emit({ type: "audio", clips: audio.clips, live: false });
            return {};
          }).catch(error => ({ error }));
          commitTail = result;
          pending.push({ id: window.id, result });
          // The next ASR/translation window can overlap the previous voice synthesis.
          // Commit audio in window order and bound the number of outstanding windows.
          if (pending.length >= 2) await commitOldest();
        }
        checkAbort(signal);
        return this.snapshot();
      } finally {
        scope.controller.abort();
        await Promise.all(pending.map(job => job.result));
        await rawAhead?.result;
        scope.dispose();
      }
    }).then(snapshot => {
      if (epoch === this.generation && !this.stopped && !this.paused)
        this.emit({ type: "state", state: snapshot.completedWindows === snapshot.totalWindows ? "complete" : "idle" });
      return snapshot;
    }).catch(error => {
      if (controller.signal.aborted || isAbort(error)) return this.snapshot();
      this.emit({ type: "warning", stage: "vod", message: errorMessage(error) });
      this.emit({ type: "state", state: "idle" });
      throw error;
    }).finally(() => {
      if (this.active?.controller === controller) this.active = undefined;
    });
    this.active = { controller, promise };
    return promise;
  }
  private async readAudioWindow(window: VodWindow, signal: AbortSignal): Promise<RawWindow> {
    const range = { start: window.start, end: window.end };
    this.emit({ type: "progress", stage: "asr", range });
    if (this.source.kind !== "vod-audio") throw new Error("Invalid audio source");
    const pcm = await this.source.read(window.readStart, window.readEnd, signal);
    checkAbort(signal);
    if (!pcm.samples.length || Math.abs(pcm.startSec - window.readStart) > 0.25 ||
        pcm.startSec + duration(pcm) < window.end - 0.5) throw new Error("Audio source returned an incomplete or misaligned window");
    let sourceLanguage = this.source.media.sourceLanguage ?? this.options.sourceLanguage;
    let transcription: Awaited<ReturnType<AsrCoordinator["recognize"]>>;
    try {
      transcription = await this.deps.asr.recognize(pcm, this.source.media, sourceLanguage, signal, this.emit, this.options.strictVodReady);
    } catch (error) {
      checkAbort(signal);
      if (isAbort(error)) throw error;
      throw new Error(`VOD STT failed at ${range.start.toFixed(1)}–${range.end.toFixed(1)}s: ${errorMessage(error)}`);
    }
    if (sourceLanguage === "auto") sourceLanguage = transcription.language ?? "auto";
    return { cues: transcription.cues.filter(cue => cue.end > window.start && cue.start < window.end),
      complete: transcription.complete, sourceLanguage };
  }
  private async prepareWindow(window: VodWindow, signal: AbortSignal, prefetched?: RawWindow,
    following?: Promise<RawWindowResult>): Promise<WindowState> {
    const range = { start: window.start, end: window.end };
    const saved = this.states.get(window.id) ?? this.cached.get(window.id);
    let cues: TranslatedCue[];
    let profile: StoryProfile | undefined;
    let complete = true;
    if (saved) {
      this.emit({ type: "progress", stage: "cache", range });
      ({ cues, profile } = saved);
    } else {
      let raw: Cue[];
      let sourceLanguage = this.source.media.sourceLanguage ?? this.options.sourceLanguage;
      if (this.captionCues) raw = this.captionCues.filter(cue => cue.start >= window.start && cue.start < window.end);
      else {
        ({ cues: raw, complete, sourceLanguage } = prefetched ?? await this.readAudioWindow(window, signal));
      }
      checkAbort(signal);
      if (this.options.strictVodReady && !complete)
        throw new Error(`VOD STT incomplete at ${range.start.toFixed(1)}–${range.end.toFixed(1)}s after audio retries`);
      const previous = this.states.get(window.id - 1) ?? this.cached.get(window.id - 1);
      const prior = this.options.coherentDialogue
        ? [...new Map([...this.cached, ...this.states])].filter(([id]) => id < window.id)
          .sort(([a], [b]) => a - b).map(([, state]) => state)
        : previous ? [previous] : [];
      const translatedContext = [...prior.flatMap(state => state.cues), ...this.seekContext]
        .sort((a, b) => a.start - b.start);
      const context = [...new Map(translatedContext.map(cue => [cue.id, cue])).values()].slice(this.options.coherentDialogue
        ? this.options.contextBudget === "compact" ? -6 : -14 : -6);
      const previousProfile = [...prior].reverse().find(state => state.profile)?.profile;
      // Compare to previous-window transcript to avoid double speech at overlapping ASR boundaries.
      raw = raw.filter(cue => !context.some(old => old.text === cue.text && old.end > cue.start + 0.02));
      if (!this.captionCues) {
        // A text-only ASR anchor can begin inside the overlap and extend into
        // the new window. Preserve that remaining coverage instead of dropping it.
        raw = raw.map(cue => {
          if (cue.start >= window.start - 0.02) return cue;
          const coveredUntil = context.reduce((end, old) =>
            old.start <= window.start && old.end > cue.start ? Math.max(end, old.end) : end, window.start);
          return { ...cue, start: Math.max(cue.start, coveredUntil) };
        }).filter(cue => cue.end > cue.start + 0.02);
        if (this.options.coherentDialogue) raw = groupDialogueCues(raw, 12, 220, true);
      }
      let surrounding: import("./types.js").TranslationRequest["sourceContext"];
      if (this.options.coherentDialogue) {
        const compactContext = this.options.contextBudget === "compact";
        const beforeCount = compactContext ? 3 : 8;
        const afterCount = compactContext ? 2 : 6;
        const before = this.captionCues
          ? this.captionCues.filter(cue => cue.start < window.start).slice(-beforeCount)
          : context.slice(-beforeCount).map(({ id, start, end, text, speaker }) => ({ id, start, end, text, speaker }));
        let after = this.captionCues
          ? this.captionCues.filter(cue => cue.start >= window.end).slice(0, afterCount)
          : ((this.states.get(window.id + 1) ?? this.cached.get(window.id + 1))?.cues ?? [])
            .slice(0, afterCount).map(({ id, start, end, text, speaker }) => ({ id, start, end, text, speaker }));
        if (!this.captionCues && !after.length && following && raw.length) {
          // The next ASR job is already running. Briefly wait for its opening
          // words when a sentence reaches the edge of the current audio window.
          const result = await Promise.race([following, delay(window.id === 0 ? 1200 : 2200, signal).then(() => undefined)]);
          if (result && "value" in result) after = result.value.cues.slice(0, afterCount);
          checkAbort(signal);
        }
        surrounding = { before, after, title: this.source.media.title };
      }
      this.emit({ type: "progress", stage: "translation", range });
      const translated = await this.deps.translation.translate(raw, { ...this.options, sourceLanguage },
        context, previousProfile, signal, this.emit, surrounding);
      ({ cues, profile } = translated);
      checkAbort(signal);
      const incomplete = cues.filter(cue => cue.quality !== "translated" || cue.styleApplied === false);
      if (this.options.strictVodReady && incomplete.length) {
        const translatedAny = cues.some(cue => cue.quality === "translated");
        const previousTranslated = previous?.cues.some(cue => cue.quality === "translated") ?? false;
        if (!this.options.allowSourceFallback || (!translatedAny && !previousTranslated))
          throw new Error(`VOD translation incomplete at ${range.start.toFixed(1)}–${range.end.toFixed(1)}s: ${incomplete.length}/${cues.length} cues after retries`);
        this.emit({ type: "warning", stage: "translation", message: `${incomplete.length} cue(s) at ${range.start.toFixed(1)}–${range.end.toFixed(1)}s could not be fully translated; playing available subtitles and original audio for untranslated cues` });
      }
      if (complete && cues.every(cue => cue.quality === "translated" && cue.styleApplied !== false)) {
        this.cached.set(window.id, { range, cues, profile });
        if (this.options.cache && this.deps.cache) {
          try { await this.deps.cache.putWindow(this.cacheKey, { range, cues, profile }); }
          catch (error) { this.emit({ type: "warning", stage: "cache", message: errorMessage(error) }); }
        }
      }
    }
    checkAbort(signal);
    // Make subtitles visible while synthesis is still in progress.
    const state: WindowState = { range, cues, profile, clips: [], ready: false };
    this.states.set(window.id, state);
    this.emit({ type: "cues", cues, live: false });
    return state;
  }
}

interface LiveJob {
  created: number;
  sequence: number;
  range: { start: number; end: number };
  controller: AbortController;
  result: Promise<{ cues: Cue[]; language?: string } | undefined>;
  dispose: () => void;
}

export class LiveSession {
  readonly kind = "live";
  private active?: AbortController;
  private ttsScope?: { controller: AbortController; dispose: () => void };
  private voiceSession: VoiceSession = {};
  private voiceGeneration = 0;
  constructor(readonly source: LiveSource, readonly options: EngineOptions,
    private readonly deps: EngineDependencies, private readonly emit: EventSink) {}
  stop(): void {
    this.ttsScope?.controller.abort();
    this.active?.abort();
  }
  /** Subsequent live utterances use the new voice; obsolete audio is discarded. */
  setVoice(voice: Voice): void {
    const next = normalizeVoice(voice);
    if (JSON.stringify(next) === JSON.stringify(this.options.voice)) return;
    this.options.voice = next;
    this.voiceSession = {};
    this.voiceGeneration++;
    if (this.active && !this.active.signal.aborted) {
      this.ttsScope?.controller.abort();
      this.ttsScope?.dispose();
      this.ttsScope = linkedAbort(this.active.signal);
    }
    this.emit({ type: "voice-changed", voice: this.options.voice });
  }
  async run(signal?: AbortSignal): Promise<void> {
    if (this.active) throw new Error("Live session already running");
    const link = linkedAbort(signal);
    this.active = link.controller;
    const activeSignal = link.controller.signal;
    this.ttsScope = linkedAbort(activeSignal);
    const pending: LiveJob[] = [];
    const pool = new PriorityPool(2);
    let finished = false;
    let sourceError: unknown;
    let notify = () => {};
    let sequence = 0;
    let ttsTail: Promise<void> = Promise.resolve();
    const ttsQueue: { controller: AbortController; dispose: () => void }[] = [];
    const push = (item: Cue | PcmAudio) => {
      const jobLink = linkedAbort(activeSignal);
      const created = performance.now();
      const index = sequence++;
      const range = "samples" in item ? { start: item.startSec, end: item.startSec + duration(item) }
        : { start: item.start, end: item.end };
      const emitForJob: EventSink = event => this.emit(event.type === "timing"
        ? { ...event, sequence: index, range: event.range ?? range } : event);
      this.emit({ type: "timing", stage: "live-chunk", elapsedMs: 0, outcome: "ok",
        sequence: index, range });
      const result = pool.run(index, jobLink.controller.signal, async () => {
        let recognized: { cues: Cue[]; language?: string };
        if ("samples" in item) {
          const output = await this.deps.asr.recognize(item, this.source.media,
            this.source.media.sourceLanguage ?? this.options.sourceLanguage, jobLink.controller.signal, emitForJob);
          recognized = { cues: output.cues, language: output.language };
        } else recognized = { cues: normalizeCues([item]) };
        checkAbort(jobLink.controller.signal);
        this.emit({ type: "transcript", cues: recognized.cues, live: true, sequence: index });
        this.emit({ type: "timing", stage: "live-transcript", elapsedMs: performance.now() - created,
          outcome: "ok", range, sequence: index, cueCount: recognized.cues.length });
        return recognized;
      }).catch(error => {
        if (!jobLink.controller.signal.aborted) this.emit({ type: "warning", stage: "live-asr", message: errorMessage(error) });
        return undefined;
      });
      pending.push({ created, range, sequence: index, controller: jobLink.controller, result, dispose: jobLink.dispose });
      if (pending.length > 4) {
        const old = pending.shift()!;
        old.controller.abort();
        old.dispose();
        this.emit({ type: "dropped", reason: "Live backlog exceeded four pending chunks" });
      }
      notify();
    };
    const abortPending = () => {
      for (const job of pending) { job.controller.abort(); job.dispose(); }
      pending.length = 0;
      for (const ttsJob of ttsQueue) { ttsJob.controller.abort(); ttsJob.dispose(); }
      ttsQueue.length = 0;
      notify();
    };
    activeSignal.addEventListener("abort", abortPending, { once: true });
    if (activeSignal.aborted) {
      this.ttsScope?.dispose();
      this.ttsScope = undefined;
      link.dispose();
      this.active = undefined;
      return;
    }
    this.emit({ type: "state", state: "running" });
    const produce = async () => {
      try {
        if (this.source.kind === "live-captions") {
          for await (const cue of this.source.cues(activeSignal)) { checkAbort(activeSignal); push(cue); }
        } else {
          const vad = new LiveVad(this.options.liveVad);
          for await (const frame of this.source.frames(activeSignal)) {
            checkAbort(activeSignal);
            for (const chunk of vad.push(frame)) push(chunk);
          }
          for (const chunk of vad.flush()) push(chunk);
        }
      } catch (error) {
        if (!activeSignal.aborted && !isAbort(error)) sourceError = error;
      } finally { finished = true; notify(); }
    };
    const producer = produce();
    const compactLive = this.options.contextBudget === "compact";
    let context: TranslatedCue[] = [];
    let profile: StoryProfile | undefined;
    try {
      while (!activeSignal.aborted) {
        const job = pending.shift();
        if (!job) {
          if (finished) break;
          await new Promise<void>(resolve => { notify = resolve; });
          continue;
        }
        try {
          const recognized = await job.result;
          checkAbort(activeSignal);
          if (!recognized) continue;
          if (performance.now() - job.created > 15000) {
            this.emit({ type: "dropped", reason: "Live chunk exceeded 15-second freshness limit" });
            continue;
          }
          let raw = recognized.cues.filter(cue => !context.some(old =>
            old.text === cue.text && old.end > cue.start + 0.02 && cue.end > old.start));
          if (this.options.coherentDialogue) raw = groupDialogueCues(raw, 12, 220, this.source.kind === "live-audio");
          if (!raw.length) continue;
          const emitForJob: EventSink = event => this.emit(event.type === "timing"
            ? { ...event, sequence: job.sequence, range: event.range ?? job.range } : event);
          const translated = await this.deps.translation.translate(raw, {
            ...this.options, sourceLanguage: this.source.media.sourceLanguage ??
              (this.options.sourceLanguage === "auto" ? recognized.language ?? "auto" : this.options.sourceLanguage)
          }, context, compactLive ? undefined : profile, activeSignal, emitForJob,
          this.options.coherentDialogue && !compactLive ? {
            before: context.slice(-8).map(({ id, start, end, text, speaker }) => ({ id, start, end, text, speaker })),
            after: [], title: this.source.media.title
          } : undefined, true);
          checkAbort(activeSignal);
          if (!compactLive) profile = translated.profile;
          context = mergeCues(context, translated.cues).slice(compactLive ? -4 : this.options.coherentDialogue ? -14 : -6);
          this.emit({ type: "cues", cues: translated.cues, live: true });
          this.emit({ type: "timing", stage: "live-translation", elapsedMs: performance.now() - job.created,
            outcome: translated.cues.some(cue => cue.quality !== "translated" || cue.styleApplied === false) ? "partial" : "ok",
            range: job.range, sequence: job.sequence, cueCount: translated.cues.length });
          if (!this.options.dubbing) continue;
          if (performance.now() - job.created > 15000) {
            this.emit({ type: "dropped", reason: "Live audio expired before synthesis" });
            continue;
          }
          // Run live TTS concurrently with subsequent translation while keeping audio emission ordered.
          const voiceGeneration = this.voiceGeneration;
          const ttsJob = linkedAbort(this.ttsScope!.controller.signal);
          ttsQueue.push(ttsJob);
          while (ttsQueue.length > 4) {
            const stale = ttsQueue.shift()!;
            stale.controller.abort();
            stale.dispose();
            this.emit({ type: "dropped", reason: "Live TTS backlog exceeded four pending utterances" });
          }
          const synthTask = this.deps.tts.synthesize(translated.cues, { ...this.options }, this.voiceSession,
            ttsJob.controller.signal, emitForJob);
          const previousTail = ttsTail;
          ttsTail = (async () => {
            let clips: AudioClip[] | undefined;
            try {
              clips = await synthTask;
            } catch (error) {
              if (!isAbort(error) && !ttsJob.controller.signal.aborted && !activeSignal.aborted) {
                this.emit({ type: "warning", stage: "live-tts", message: errorMessage(error) });
              }
            } finally {
              const idx = ttsQueue.indexOf(ttsJob);
              if (idx !== -1) ttsQueue.splice(idx, 1);
              ttsJob.dispose();
            }
            await previousTail;
            if (activeSignal.aborted) return;
            if (voiceGeneration !== this.voiceGeneration) {
              this.emit({ type: "dropped", reason: "Live speech was synthesized for the previous voice" });
              return;
            }
            if (!clips) return;
            if (performance.now() - job.created <= 15000) {
              this.emit({ type: "audio", clips, live: true });
              this.emit({ type: "timing", stage: "live-voice", elapsedMs: performance.now() - job.created,
                outcome: clips.length || !translated.cues.length ? "ok" : "partial", range: job.range,
                sequence: job.sequence, cueCount: clips.length });
            } else {
              this.emit({ type: "dropped", reason: "Live synthesized speech arrived too late" });
            }
          })();
        } finally { job.dispose(); }
      }
      await ttsTail;
      if (sourceError) throw sourceError;
    } catch (error) {
      if (!activeSignal.aborted && !isAbort(error)) throw error;
    } finally {
      const stopped = activeSignal.aborted;
      this.ttsScope?.controller.abort();
      link.controller.abort();
      await producer;
      await ttsTail.catch(() => {});
      activeSignal.removeEventListener("abort", abortPending);
      this.ttsScope?.dispose();
      this.ttsScope = undefined;
      link.dispose();
      this.active = undefined;
      this.emit({ type: "state", state: stopped ? "stopped" : "complete" });
    }
  }
}
