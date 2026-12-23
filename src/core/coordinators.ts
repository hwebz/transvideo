import { compactSilence, duration, resample, restoreTimestamp, rms, slicePcm, wavEncoder } from "./audio.js";
import { continuesDialogue, mergeCues, normalizeCues } from "./captions.js";
import { buildTranslationSystemPrompt, normalizeTranslationStyle, requestsStyledTranslation } from "./styles.js";
import type { AsrProvider, AudioClip, AudioEncoder, AudioAsset, Cue, EngineOptions, EventSink, Media,
  PcmAudio, StoryProfile, TranslatedCue, TranslationProvider, TranslationRequest, TtsProvider } from "./types.js";
import { checkAbort, delay, errorMessage, isAbort, LruCache, PriorityPool, ProviderError, retryable } from "./util.js";

class ProviderChain<P extends { id: string }> {
  private readonly cooldowns = new Map<string, number>();
  constructor(readonly providers: readonly P[]) {
    if (new Set(providers.map(p => p.id)).size !== providers.length) throw new Error("Duplicate provider IDs");
  }
  async run<T>(work: (provider: P) => Promise<T>, signal: AbortSignal, preferred?: string,
    filter: (provider: P) => boolean = () => true): Promise<{ provider: P; value: T }> {
    const now = Date.now();
    const ordered = this.providers.filter(filter).sort((a, b) => {
      const coldA = (this.cooldowns.get(a.id) ?? 0) > now;
      const coldB = (this.cooldowns.get(b.id) ?? 0) > now;
      if (coldA !== coldB) return Number(coldA) - Number(coldB);
      return Number(b.id === preferred) - Number(a.id === preferred);
    });
    let last: unknown = new ProviderError("No provider configured", false);
    for (const provider of ordered) {
      checkAbort(signal);
      try {
        const value = await work(provider);
        checkAbort(signal);
        this.cooldowns.delete(provider.id);
        return { provider, value };
      } catch (error) {
        if (signal.aborted || isAbort(error)) throw error;
        last = error;
        const wait = error instanceof ProviderError ? error.retryAfterMs : 0;
        this.cooldowns.set(provider.id, Date.now() + Math.max(wait, 10000));
      }
    }
    throw last;
  }
}

export class AsrCoordinator {
  private readonly chain: ProviderChain<AsrProvider>;
  private readonly maxAudioSec: number;
  constructor(providers: readonly AsrProvider[], private readonly encoder: AudioEncoder = wavEncoder,
    private readonly minimumSplitSec = 4, private readonly anchorConcurrency = 1) {
    this.chain = new ProviderChain(providers);
    this.maxAudioSec = Math.min(Infinity, ...providers.map(provider => provider.maxAudioSec ?? Infinity));
    if (!(this.maxAudioSec > 0)) throw new Error("ASR audio duration limit must be positive");
    if (!Number.isInteger(anchorConcurrency) || anchorConcurrency < 1) throw new Error("Invalid ASR concurrency");
  }
  async recognize(input: PcmAudio, media: Media, language: string, signal: AbortSignal,
    emit: EventSink = () => {}, recover = false): Promise<{ cues: Cue[]; complete: boolean; language?: string }> {
    const pcm = resample(input);
    if (duration(pcm) > this.maxAudioSec + 1 / pcm.sampleRate) {
      let start = pcm.startSec;
      const end = start + duration(pcm);
      let cues: Cue[] = [];
      let complete = true;
      let detected: string | undefined;
      let lastError: unknown;
      const anchors: PcmAudio[] = [];
      while (start < end - 0.0001) {
        checkAbort(signal);
        const target = Math.min(end, start + this.maxAudioSec);
        // Look for a low-energy boundary in the last second of a full slice.
        let cut = target;
        if (target < end) {
          let lowest = Infinity;
          for (let t = Math.max(start + this.maxAudioSec * 0.7, target - 1); t <= target; t += 0.1) {
            const energy = rms(slicePcm(pcm, t - 0.045, t + 0.045).samples);
            if (energy < lowest) { lowest = energy; cut = t; }
          }
        }
        anchors.push(slicePcm(pcm, start, cut));
        start = cut;
      }
      for (let i = 0; i < anchors.length; i += this.anchorConcurrency) {
        const results = await Promise.allSettled(anchors.slice(i, i + this.anchorConcurrency)
          .map(anchor => this.recognize(anchor, media, language, signal, emit, recover)));
        for (const result of results) {
          checkAbort(signal);
          if (result.status === "fulfilled") {
            cues = mergeCues(cues, result.value.cues);
            complete &&= result.value.complete;
            detected ??= result.value.language;
          } else {
            if (!retryable(result.reason)) throw result.reason;
            lastError = result.reason;
            complete = false;
            emit({ type: "warning", stage: "asr", message: `ASR anchor slice failed: ${errorMessage(result.reason)}` });
          }
        }
      }
      if (!complete && !cues.length && lastError) throw lastError;
      return { cues, complete, language: detected };
    }
    const compacted = compactSilence(pcm);
    if (!compacted.audio.samples.length) return { cues: [], complete: true };
    try {
      let encoded;
      try {
        encoded = await this.encoder.encode(compacted.audio, signal);
      } catch (error) {
        checkAbort(signal);
        if (isAbort(error)) throw error;
        encoded = await wavEncoder.encode(compacted.audio, signal);
      }
      const { value } = await this.chain.run(async provider => {
        for (let attempt = 0; ; attempt++) {
          const start = performance.now();
          let outcome: "ok" | "error" = "error";
          let retryDelay = 0;
          try {
            const response = await provider.transcribe(encoded, { language, durationSec: duration(compacted.audio), title: media.title }, signal);
            outcome = "ok";
            return response;
          } catch (error) {
            checkAbort(signal);
            retryDelay = Math.max(500, error instanceof ProviderError ? error.retryAfterMs : 0);
            if (!recover || attempt > 0 || !retryable(error) || retryDelay > 4000) throw error;
            emit({ type: "warning", stage: "asr", message: `Retrying STT at ${pcm.startSec.toFixed(1)}s: ${errorMessage(error)}` });
          } finally {
            emit({ type: "timing", stage: "stt-request", elapsedMs: performance.now() - start, outcome,
              provider: provider.id, audioDurationSec: duration(compacted.audio),
              range: { start: pcm.startSec, end: pcm.startSec + duration(pcm) } });
          }
          await delay(retryDelay, signal);
        }
      }, signal);
      let cues = normalizeCues(value.segments.filter(segment =>
        Number.isFinite(segment.start) && Number.isFinite(segment.end) && segment.end > segment.start &&
        segment.start < duration(compacted.audio) && segment.end > 0).map((segment, i) => ({
        ...segment,
        id: `asr-${Math.round(pcm.startSec * 1000)}-${i}`,
        start: restoreTimestamp(segment.start, compacted.offsets, "start"),
        end: restoreTimestamp(segment.end, compacted.offsets, "end")
      }))).filter(cue => /[\p{L}\p{N}]/u.test(cue.text.replace(/\[[^\]]*\]|\([^)]*\)/g, "")));
      const coverage = cues.reduce((sum, cue) => sum + Math.max(0, cue.end - cue.start), 0);
      const filler = /^(?:thank(?:s| you)(?: for watching)?|subscribe|bye|uh|um|hmm|cảm ơn(?: đã theo dõi)?|谢谢观看)[.!?。！]*$/iu;
      if (duration(pcm) >= 4 && coverage / duration(pcm) < 0.05 && cues.length &&
          cues.every(cue => filler.test(cue.text.trim()))) {
        cues = [];
        emit({ type: "warning", stage: "asr", message: "Discarded low-coverage probable ASR filler" });
      }
      return { cues, complete: true, language: value.language };
    } catch (error) {
      checkAbort(signal);
      if (!retryable(error) || (error instanceof ProviderError && error.retryAfterMs > 0) ||
          duration(pcm) < this.minimumSplitSec * 2) throw error;
      emit({ type: "warning", stage: "asr", message: "ASR request failed; retrying shorter audio slices" });
      const midpoint = pcm.startSec + duration(pcm) / 2;
      const slices = [slicePcm(pcm, pcm.startSec, midpoint), slicePcm(pcm, midpoint, pcm.startSec + duration(pcm))];
      let cues: Cue[] = [];
      let complete = true;
      let detected: string | undefined;
      for (const slice of slices) {
        try {
          const result = await this.recognize(slice, media, language, signal, emit, recover);
          cues = mergeCues(cues, result.cues);
          complete &&= result.complete;
          detected ??= result.language;
        } catch (sliceError) {
          checkAbort(signal);
          if (!retryable(sliceError)) throw sliceError;
          complete = false;
          emit({ type: "warning", stage: "asr", message: `Audio slice failed: ${errorMessage(sliceError)}` });
        }
      }
      if (!complete && !cues.length) throw error;
      return { cues, complete, language: detected };
    }
  }
}

function batches(cues: readonly Cue[], maxLines = 55, maxChars = 5800): Cue[][] {
  const output: Cue[][] = [];
  let batch: Cue[] = [];
  let size = 0;
  for (const cue of cues) {
    if (batch.length && (batch.length >= maxLines || size + cue.text.length > maxChars)) {
      output.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(cue);
    size += cue.text.length;
  }
  if (batch.length) output.push(batch);
  return output;
}

function looksUntranslated(cue: Cue, translated: string, options: EngineOptions): boolean {
  if (cue.text.trim() !== translated.trim()) return false;
  const source = options.sourceLanguage.toLowerCase().split("-")[0];
  const target = options.targetLanguage.toLowerCase().split("-")[0];
  if (source === target) return false;
  const latinTarget = ["vi", "en", "fr", "es", "de", "pt", "id", "it"].includes(target ?? "");
  // Names, digits, punctuation and short loanwords can legitimately remain identical.
  if (latinTarget && /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]{3,}/u.test(cue.text)) return true;
  return source !== "auto" && cue.text.trim().split(/\s+/).length >= 5 && /\p{L}/u.test(cue.text);
}

export function mergeProfile(a?: StoryProfile, b?: StoryProfile): StoryProfile | undefined {
  if (!b) return a;
  return { ...a, ...b, summary: b.summary || a?.summary, genre: b.genre || a?.genre,
    characters: { ...a?.characters, ...b.characters }, terms: { ...a?.terms, ...b.terms } };
}

function contextSlice<T extends Cue>(cues: readonly T[], limit: number, fromEnd: boolean, maxCharacters = 3600): T[] {
  const candidates = fromEnd ? [...cues].reverse() : cues;
  const selected: T[] = [];
  let characters = 0;
  for (const cue of candidates) {
    if (selected.length >= limit) break;
    const size = cue.text.length + ("translated" in cue ? String(cue.translated).length : 0);
    if (selected.length && characters + size > maxCharacters) break;
    selected.push(cue);
    characters += size;
  }
  return fromEnd ? selected.reverse() : selected;
}

function compactProfile(profile?: StoryProfile): StoryProfile | undefined {
  if (!profile) return undefined;
  const entries = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .slice(-24).map(([key, text]) => [key.slice(0, 80), text.slice(0, 180)])) : undefined;
  return { summary: typeof profile.summary === "string" ? profile.summary.slice(0, 900) : undefined,
    genre: typeof profile.genre === "string" ? profile.genre.slice(0, 120) : undefined,
    characters: entries(profile.characters), terms: entries(profile.terms) };
}

export class TranslationCoordinator {
  private readonly chain: ProviderChain<TranslationProvider>;
  private readonly cache = new LruCache<string, { translated: string; dubText?: string; provider: string; styleApplied?: boolean }>(800);
  readonly identity: string;
  constructor(providers: readonly TranslationProvider[]) {
    this.chain = new ProviderChain(providers);
    this.identity = JSON.stringify(providers.map(provider => provider.id));
  }
  async translate(cues: readonly Cue[], options: EngineOptions, context: readonly TranslatedCue[],
    profile: StoryProfile | undefined, signal: AbortSignal, emit: EventSink = () => {},
    surrounding?: TranslationRequest["sourceContext"], live = false):
    Promise<{ cues: TranslatedCue[]; profile?: StoryProfile }> {
    const output: TranslatedCue[] = [];
    const compactContext = options.contextBudget === "compact";
    const liveCompact = live && compactContext;
    let currentProfile = liveCompact ? undefined : (options.coherentDialogue ? compactProfile(profile) : profile);
    const style = normalizeTranslationStyle(options.style);
    const styled = requestsStyledTranslation(style, options.systemPrompt);
    const promptIdentity = buildTranslationSystemPrompt(style, options.systemPrompt, options.coherentDialogue, liveCompact);
    let index = 0;
    for (const batch of batches(cues)) {
      checkAbort(signal);
      const translatedHistory = [...context, ...output].filter(c => c.quality === "translated");
      const tail = liveCompact
        ? contextSlice(translatedHistory, 4, true, 700)
        : options.coherentDialogue
          ? contextSlice(translatedHistory, compactContext ? 6 : 14, true, compactContext ? 1800 : 3600)
          : translatedHistory.slice(-6);
      const translatedIds = new Set(tail.map(cue => cue.id));
      const sourceContext = options.coherentDialogue && !liveCompact ? {
        before: contextSlice([...(surrounding?.before ?? []), ...cues.slice(0, index)]
          .filter(cue => !translatedIds.has(cue.id)), compactContext ? 3 : 8, true, compactContext ? 800 : 1800),
        after: contextSlice([...cues.slice(index + batch.length), ...(surrounding?.after ?? [])],
          compactContext ? 2 : 6, false, compactContext ? 600 : 1200),
        title: surrounding?.title?.slice(0, 300)
      } : undefined;
      const profileAtStart = currentProfile;
      const batchIdentity = options.coherentDialogue && !liveCompact ? batch.map(cue => [cue.text, cue.speaker, cue.start, cue.end]) : undefined;
      const cacheKey = (cue: Cue) => JSON.stringify([this.identity, options.sourceLanguage,
        options.targetLanguage, promptIdentity, options.translationMode, cue.text, cue.speaker, tail.map(c => [c.text, c.translated]),
        profileAtStart, ...(options.coherentDialogue && !liveCompact ? [cue.start, cue.end, batchIdentity, sourceContext] : [])]);
      const rows = new Map<string, TranslatedCue>();
      const missing: Cue[] = [];
      for (const cue of batch) {
        const hit = this.cache.get(cacheKey(cue));
        if (hit && options.translationMode === "fast") rows.set(cue.id, { ...cue, ...hit, quality: "translated" });
        else missing.push(cue);
      }
      if (missing.length) {
        const request: TranslationRequest = { cues: missing, sourceLanguage: options.sourceLanguage,
          targetLanguage: options.targetLanguage, style, systemPrompt: options.systemPrompt, context: tail, profile: profileAtStart,
          coherentDialogue: options.coherentDialogue, sourceContext, contextBudget: compactContext ? "compact" : "balanced",
          ...(live ? { live: true } : {}) };
        const unresolved = new Map(missing.map(cue => [cue.id, cue]));
        // Keep successful rows across fallback calls; only missing rows go to the next engine.
        const attempt = (filter: (provider: TranslationProvider) => boolean = () => true, subset?: Cue[]) => this.chain.run(async (provider) => {
            const input = (subset ?? [...unresolved.values()]).filter(cue => unresolved.has(cue.id));
            if (!input.length) return;
            const requested = new Set(input.map(cue => cue.id));
            const start = performance.now();
            let outcome: "ok" | "error" = "error";
            let result: Awaited<ReturnType<typeof provider.translate>> | undefined;
            try {
              const unstyled = styled && provider.supportsSystemPrompt === false;
              const contextWithResolved = options.coherentDialogue && sourceContext ? {
                ...sourceContext, otherCues: batch.filter(cue => !unresolved.has(cue.id))
              } : sourceContext;
              const knownTranslations = liveCompact
                ? contextSlice([...tail, ...rows.values()].filter(cue => cue.quality === "translated")
                  .sort((a, b) => a.start - b.start), 4, true, 700)
                : options.coherentDialogue
                  ? contextSlice([...tail, ...rows.values()].filter(cue => cue.quality === "translated")
                    .sort((a, b) => a.start - b.start), compactContext ? 6 : 14, true, compactContext ? 1800 : 3600) : tail;
              result = await provider.translate({ ...request, cues: input, context: knownTranslations,
                ...(subset ? { compactResponse: true } : {}),
                sourceContext: contextWithResolved, profile: currentProfile,
                ...(unstyled ? { style: "general", systemPrompt: undefined } : {}) }, signal);
              outcome = "ok";
            } finally {
              emit({ type: "timing", stage: "translation-request", elapsedMs: performance.now() - start,
                outcome, provider: provider.id, cueCount: input.length,
                inputTokens: result?.usage?.inputTokens, outputTokens: result?.usage?.outputTokens });
            }
            checkAbort(signal);
            for (const row of result.translations) {
              const cue = unresolved.get(row.id);
              if (!cue || !requested.has(row.id) || typeof row.text !== "string" || !row.text.trim() || looksUntranslated(cue, row.text, options)) continue;
              const data = { translated: row.text.trim(), dubText: row.dubText?.trim() || undefined, provider: provider.id,
                ...(styled ? { styleApplied: provider.supportsSystemPrompt !== false } : {}) };
              rows.set(cue.id, { ...cue, ...data, quality: "translated" });
              if (data.styleApplied !== false) this.cache.set(cacheKey(cue), data);
              unresolved.delete(row.id);
            }
            if (!liveCompact) {
              currentProfile = mergeProfile(currentProfile, options.coherentDialogue ? compactProfile(result.profile) : result.profile);
              if (options.coherentDialogue) currentProfile = compactProfile(currentProfile);
            }
            if (input.some(cue => unresolved.has(cue.id))) throw new ProviderError("Missing translated cues");
          }, signal, undefined, filter);
        const styledFilter = (provider: TranslationProvider) => !styled || provider.supportsSystemPrompt !== false;
        try {
          await attempt(styledFilter);
        } catch (error) {
          checkAbort(signal);
          if (isAbort(error)) throw error;
          let lastError = error;
          // A partial reply can be repaired even when only one provider is configured.
          if (options.strictVodReady && !live && retryable(error) &&
              (!(error instanceof ProviderError) || error.retryAfterMs <= 4000)) {
            // Retry only unresolved rows in small requests, preserving already
            // translated context and avoiding a repeat of the entire window.
            await delay(Math.max(350, error instanceof ProviderError ? error.retryAfterMs : 0), signal);
            for (const group of batches([...unresolved.values()], 3, 1000)) {
              try { await attempt(styledFilter, group); }
              catch (retryError) {
                checkAbort(signal);
                if (isAbort(retryError)) throw retryError;
                lastError = retryError;
                if (!retryable(retryError) || (retryError instanceof ProviderError && retryError.retryAfterMs > 0)) break;
                // Missing rows in a small batch get one final individual request.
                if (group.length > 1 && retryError instanceof ProviderError &&
                    /Missing translated cues|not valid JSON|has no rows/.test(retryError.message)) {
                  for (const cue of group.filter(cue => unresolved.has(cue.id))) {
                    try { await attempt(styledFilter, [cue]); }
                    catch (singleError) { checkAbort(signal); if (isAbort(singleError)) throw singleError; lastError = singleError; }
                  }
                }
              }
            }
          } else if (unresolved.size < missing.length) {
            try { await attempt(styledFilter); }
            catch (retryError) { checkAbort(signal); if (isAbort(retryError)) throw retryError; lastError = retryError; }
          }
          if (unresolved.size && styled && this.chain.providers.some(provider => provider.supportsSystemPrompt === false)) {
            try {
              await attempt(provider => provider.supportsSystemPrompt === false);
            } catch (fallbackError) { checkAbort(signal); if (isAbort(fallbackError)) throw fallbackError; }
            if ([...rows.values()].some(row => row.styleApplied === false)) {
              emit({ type: "warning", stage: "translation", message: "A plain translation provider returned cues without the requested style" });
            }
          }
          if (unresolved.size) emit({ type: "warning", stage: "translation", message: `${unresolved.size} cue(s) could not be translated: ${errorMessage(lastError)}` });
        }
        for (const cue of unresolved.values()) {
          rows.set(cue.id, { ...cue, translated: cue.text, provider: "source", quality: "source" });
        }
      }
      output.push(...batch.map(cue => rows.get(cue.id)!));
      index += batch.length;
    }
    return { cues: output, profile: currentProfile };
  }
}

export interface TtsBlock {
  id: string;
  start: number;
  end: number;
  cueIds: string[];
  text: string;
}

function spokenText(cue: TranslatedCue, pronunciation: Record<string, string>): string {
  let text = (cue.dubText || cue.translated).replace(/\[[^\]]*\]|♪|♫/g, "").trim();
  for (const [from, to] of Object.entries(pronunciation)) if (from) text = text.split(from).join(to);
  return text;
}

export function planTtsBlocks(cues: readonly TranslatedCue[], options: EngineOptions,
  maxDuration = 12, maxChars = 1000): TtsBlock[] {
  if (!Number.isInteger(maxChars) || maxChars < 1 || !Number.isFinite(maxDuration) || maxDuration <= 0)
    throw new Error("Invalid TTS block limits");
  const blocks: TtsBlock[] = [];
  let previousCue: TranslatedCue | undefined;
  for (const cue of cues) {
    if (cue.quality !== "translated") { previousCue = undefined; continue; }
    const text = spokenText(cue, options.pronunciation);
    if (!text) { previousCue = undefined; continue; }
    if (text.length > maxChars) {
      let offset = 0;
      let index = 0;
      while (offset < text.length) {
        let end = Math.min(text.length, offset + maxChars);
        if (end < text.length) {
          const boundary = text.lastIndexOf(" ", end);
          if (boundary > offset + maxChars / 2) end = boundary;
          if (/[\uD800-\uDBFF]/.test(text[end - 1]!) && end - offset > 1) end--;
        }
        const part = text.slice(offset, end).trim();
        const startSec = cue.start + (cue.end - cue.start) * offset / text.length;
        const endSec = cue.start + (cue.end - cue.start) * end / text.length;
        if (part) blocks.push({ id: `tts-${cue.id}-${index++}`, start: startSec, end: endSec, cueIds: [cue.id], text: part });
        offset = end;
      }
      previousCue = undefined;
      continue;
    }
    const previous = blocks.at(-1);
    const combine = previous && (options.coherentDialogue
      ? previousCue && (continuesDialogue(previousCue, cue) ||
        continuesDialogue({ ...previousCue, text: spokenText(previousCue, options.pronunciation) }, { ...cue, text }))
      : options.translationMode === "contextual") &&
      cue.start - previous.end <= 0.65 && cue.end - previous.start <= maxDuration &&
      previous.text.length + text.length + 1 <= maxChars;
    if (combine && previous) {
      if (options.coherentDialogue && /^\p{Ll}/u.test(text)) previous.text = previous.text.replace(/(?<!\.)\.$/u, "");
      previous.text += /^[,.;:!?。，、！？)]/u.test(text) ? text : " " + text;
      previous.end = Math.max(previous.end, cue.end);
      previous.cueIds.push(cue.id);
    } else blocks.push({ id: `tts-${cue.id}`, start: cue.start, end: cue.end, cueIds: [cue.id], text });
    previousCue = cue;
  }
  return blocks;
}

export interface VoiceSession { preferred?: string }

export class TtsCoordinator {
  private readonly chain: ProviderChain<TtsProvider>;
  private readonly pool: PriorityPool;
  private readonly cache = new LruCache<string, AudioAsset>(200);
  constructor(providers: readonly TtsProvider[], concurrency = 4) {
    this.chain = new ProviderChain(providers);
    this.pool = new PriorityPool(concurrency);
  }
  async synthesize(cues: readonly TranslatedCue[], options: EngineOptions, voiceSession: VoiceSession,
    signal: AbortSignal, emit: EventSink = () => {}): Promise<AudioClip[]> {
    if (!options.dubbing) return [];
    const blocks = planTtsBlocks(cues, options);
    const synth = async (block: TtsBlock): Promise<AudioClip | undefined> => {
      try {
        const initialPreference = voiceSession.preferred;
        const { provider, value } = await this.chain.run(async candidate => {
          const resolvedVoice = candidate.resolveVoice?.(options.voice) ?? options.voice.providerVoices?.[candidate.id] ?? options.voice.id;
          const key = JSON.stringify([candidate.id, options.targetLanguage, resolvedVoice, options.voice.instructions, options.speechRate, block.text]);
          const cached = this.cache.get(key);
          if (cached) return cached;
          for (let attempt = 0; ; attempt++) {
            try {
              const started = performance.now();
              let outcome: "ok" | "error" = "error";
              let asset;
              try {
                asset = await candidate.synthesize(block.text,
                  { language: options.targetLanguage, voice: options.voice, rate: options.speechRate }, signal);
                outcome = "ok";
              } finally {
                emit({ type: "timing", stage: "tts-request", elapsedMs: performance.now() - started,
                  outcome, provider: candidate.id, range: { start: block.start, end: block.end } });
              }
              if (!asset.bytes.length || !Number.isFinite(asset.durationSec) || asset.durationSec <= 0)
                throw new ProviderError("TTS returned invalid audio");
              this.cache.set(key, asset);
              return asset;
            } catch (error) {
              if (!retryable(error) || attempt >= 1) throw error;
              await delay(Math.min(30000, Math.max(250, error instanceof ProviderError ? error.retryAfterMs : 0)), signal);
            }
          }
        }, signal, initialPreference);
        if (!voiceSession.preferred || voiceSession.preferred === initialPreference) voiceSession.preferred = provider.id;
        return { ...value, ...block, provider: provider.id,
          voice: provider.resolveVoice?.(options.voice) ?? options.voice.providerVoices?.[provider.id] ?? options.voice.id };
      } catch (error) {
        checkAbort(signal);
        if (isAbort(error)) throw error;
        emit({ type: "warning", stage: "tts", message: `Voice unavailable for ${block.id}: ${errorMessage(error)}` });
        return undefined;
      }
    };
    // Resolve the first block before opening parallel slots, so the session starts with a known provider.
    const head = blocks.shift();
    if (!head) return [];
    const first = await this.pool.run(head.start, signal, () => synth(head));
    const rest = await Promise.all(blocks.map(block => this.pool.run(block.start, signal, () => synth(block))));
    return [first, ...rest].filter((clip): clip is AudioClip => clip !== undefined);
  }
}
