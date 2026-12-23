import { duration, validatePcm } from "./audio.js";
import { mergeCues, normalizeCues } from "./captions.js";
import type { AsrCoordinator } from "./coordinators.js";
import type { Cue, Media, TimeRange, VodAudioSource, VodSource } from "./types.js";
import { checkAbort, delay, errorMessage, ProviderError, retryable } from "./util.js";

export interface SummaryRequest {
  title?: string;
  language: string;
  prompt?: string;
  content: string;
  phase: "notes" | "final";
  complete: boolean;
  maxCharacters?: number;
}

export interface SummaryResponse {
  text: string;
  usage?: { inputTokens?: number; outputTokens?: number };
  /** Providers can report extra transport attempts, e.g. a rejected streaming request. */
  requests?: number;
}

export interface SummaryProvider {
  id: string;
  summarize(request: SummaryRequest, signal: AbortSignal, onText?: (text: string) => void): Promise<SummaryResponse>;
}

/** Previously recognized text and the intervals known to have been processed. */
export interface SummaryTranscript {
  cues: readonly Cue[];
  ranges?: readonly TimeRange[];
  complete?: boolean;
  warnings?: readonly string[];
}

export type SummaryInput =
  | { source: VodSource; prepared?: SummaryTranscript }
  | { media: Media; transcript: SummaryTranscript; sourceKind?: VideoSummary["source"] };

export interface SummaryOptions {
  language: string;
  prompt?: string;
  sourceLanguage?: string;
  /** Character budget per LLM input, independent of the provider's tokenization. */
  maxInputCharacters?: number;
  /** Keep occasional time anchors while forwarding all speech. Defaults to one minute. */
  timestampIntervalSec?: number;
  audioWindowSec?: number;
  /** Save the acquired transcript before the first LLM request. */
  onTranscript?: (value: { media: Media; source: VideoSummary["source"]; transcript: SummaryTranscript }) => void | Promise<void>;
  /** Cumulative final summary text. An empty string resets an unsuccessful attempt. */
  onText?: (text: string) => void;
}

export interface SummaryProgress {
  stage: "transcribing" | "summarizing" | "merging";
  done: number;
  total: number;
  waiting?: boolean;
  attempt?: number;
}

export interface VideoSummary {
  text: string;
  source: "captions" | "audio" | "captured";
  complete: boolean;
  durationSec?: number;
  coveredSec: number;
  ranges: TimeRange[];
  cueCount: number;
  provider: string;
  requests: number;
  inputTokens?: number;
  outputTokens?: number;
  warnings: string[];
}

function rangesOf(ranges: readonly TimeRange[], limit = Infinity): TimeRange[] {
  const output: TimeRange[] = [];
  for (const range of ranges.map(r => ({ start: Math.max(0, r.start), end: Math.min(limit, r.end) }))
    .filter(r => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start).sort((a, b) => a.start - b.start)) {
    const last = output.at(-1);
    if (last && range.start <= last.end + 0.01) last.end = Math.max(last.end, range.end);
    else output.push(range);
  }
  return output;
}

const covered = (ranges: readonly TimeRange[]) => ranges.reduce((sum, range) => sum + range.end - range.start, 0);

function missingRanges(ranges: readonly TimeRange[], end: number): TimeRange[] {
  let cursor = 0;
  const missing: TimeRange[] = [];
  for (const range of ranges) {
    if (range.start > cursor + 0.01) missing.push({ start: cursor, end: range.start });
    cursor = Math.max(cursor, range.end);
  }
  if (end > cursor + 0.01) missing.push({ start: cursor, end });
  return missing;
}

function timestamp(seconds: number): string {
  const value = Math.max(0, Math.floor(seconds));
  return [Math.floor(value / 3600), Math.floor(value / 60) % 60, value % 60]
    .map(part => String(part).padStart(2, "0")).join(":");
}

function pack(lines: readonly string[], budget: number): string[] {
  const batches: string[] = [];
  let current = "";
  for (const line of lines) {
    // Long cues are uncommon but must not overflow a single request.
    for (let start = 0; start < line.length; start += budget) {
      const part = line.slice(start, start + budget);
      if (current && current.length + part.length + 1 > budget) {
        batches.push(current);
        current = "";
      }
      current += `${current ? "\n" : ""}${part}`;
    }
  }
  if (current) batches.push(current);
  return batches;
}

function compactTranscript(cues: readonly Cue[], interval: number): string[] {
  const lines: string[] = [];
  let bucket = -1;
  let speaker: string | undefined;
  let current: string[] = [];
  for (const cue of cues) {
    const next = Math.floor(cue.start / interval);
    if (next !== bucket) {
      if (current.length) lines.push(current.join(" "));
      bucket = next;
      current = [`[${timestamp(bucket * interval)}]`];
      speaker = undefined;
    }
    if (cue.speaker && cue.speaker !== speaker) current.push(`${cue.speaker}:`);
    speaker = cue.speaker;
    current.push(cue.text);
  }
  if (current.length) lines.push(current.join(" "));
  return lines;
}

export class VideoSummarizer {
  constructor(private readonly provider: SummaryProvider, private readonly asr?: AsrCoordinator) {}

  private async transcribe(source: VodAudioSource, prepared: SummaryTranscript | undefined, options: SummaryOptions,
    signal: AbortSignal, emit: (progress: SummaryProgress) => void): Promise<SummaryTranscript> {
    const total = source.media.durationSec;
    if (!Number.isFinite(total) || total <= 0) throw new Error("A finite video duration is required for audio summarization");
    const known = rangesOf(prepared?.ranges ?? [], total);
    let cues = normalizeCues(prepared?.cues ?? []).filter(cue => known.some(range => cue.start >= range.start - 0.01 && cue.end <= range.end + 0.5));
    const ranges = [...known];
    const warnings = [...(prepared?.warnings ?? [])];
    const remaining = missingRanges(known, total);
    if (remaining.length && !this.asr) throw new Error("Speech recognition is required for video audio");
    const windowSec = Math.max(4, Math.min(60, Number.isFinite(options.audioWindowSec) ? options.audioWindowSec! : 30));
    let processed = covered(known);
    let consecutiveFailures = 0;
    let lastFailure: unknown;
    let language = source.media.sourceLanguage || options.sourceLanguage || "auto";
    emit({ stage: "transcribing", done: processed, total });
    outer: for (const range of remaining) {
      for (let start = range.start; start < range.end - 0.001; start += windowSec) {
        checkAbort(signal);
        const end = Math.min(range.end, start + windowSec);
        try {
          const pcm = await source.read(start, end, signal);
          validatePcm(pcm);
          if (!pcm.samples.length || Math.abs(pcm.startSec - start) > 0.25 || pcm.startSec + duration(pcm) < end - 0.5)
            throw new Error("Audio source returned an incomplete interval");
          const result = await this.asr!.recognize(pcm, source.media, language, signal, undefined, true);
          cues = mergeCues(cues, result.cues);
          if (language === "auto" && result.language) language = result.language;
          if (result.complete) { ranges.push({ start, end }); consecutiveFailures = 0; }
          else {
            warnings.push(`Incomplete speech recognition at ${timestamp(start)}–${timestamp(end)}`);
            if (++consecutiveFailures >= 2) break outer;
          }
        } catch (error) {
          checkAbort(signal);
          lastFailure = error;
          warnings.push(`Audio ${timestamp(start)}–${timestamp(end)}: ${errorMessage(error)}`);
          if (!retryable(error) || ++consecutiveFailures >= 2) break outer;
        }
        processed += end - start;
        emit({ stage: "transcribing", done: Math.min(total, processed), total });
      }
    }
    if (!cues.length && lastFailure) throw lastFailure;
    const merged = rangesOf(ranges, total);
    return { cues, ranges: merged, complete: !missingRanges(merged, total).length, warnings };
  }

  async summarize(input: SummaryInput, options: SummaryOptions, signal = new AbortController().signal,
    emit: (progress: SummaryProgress) => void = () => {}): Promise<VideoSummary> {
    checkAbort(signal);
    if (!options.language.trim()) throw new Error("Choose a summary language");
    const budget = Math.max(3000, Math.min(24000, Math.floor(Number.isFinite(options.maxInputCharacters) ? options.maxInputCharacters! : 24000)));
    const interval = Math.max(1, Math.min(300, Math.floor(Number.isFinite(options.timestampIntervalSec) ? options.timestampIntervalSec! : 60)));
    const media = "source" in input ? input.source.media : input.media;
    let transcript: SummaryTranscript;
    let source: VideoSummary["source"];
    if ("transcript" in input) {
      transcript = input.transcript;
      source = input.sourceKind ?? "captured";
    } else if (input.source.kind === "captions") {
      transcript = { cues: await input.source.readCues(signal), ranges: [{ start: 0, end: input.source.media.durationSec }], complete: true };
      source = "captions";
    } else {
      transcript = await this.transcribe(input.source, input.prepared, options, signal, emit);
      source = "audio";
    }
    checkAbort(signal);
    const cues = normalizeCues(transcript.cues);
    if (!cues.length) throw new Error("No speech or subtitle text is available to summarize");
    const ranges = rangesOf(transcript.ranges ?? cues.map(cue => ({ start: cue.start, end: cue.end })), media.durationSec);
    const complete = Boolean(transcript.complete);
    await options.onTranscript?.({ media, source, transcript: { ...transcript, cues, ranges, complete } });
    checkAbort(signal);
    let requests = 0, inputTokens: number | undefined, outputTokens: number | undefined;
    const noteLimit = Math.min(1800, Math.floor(budget / 3));
    const call = async (content: string, phase: SummaryRequest["phase"], progress: SummaryProgress): Promise<string> => {
      for (let attempt = 0; ; attempt++) {
        checkAbort(signal);
        requests++;
        emit({ ...progress, waiting: true, attempt: attempt + 1 });
        let receivedText = false;
        const onText = phase === "final" && options.onText ? (text: string) => {
          if (text.trim()) receivedText = true;
          options.onText!(text);
        } : undefined;
        onText?.("");
        try {
          const result = await this.provider.summarize({ title: media.title, language: options.language, prompt: options.prompt?.trim(),
            content, phase, complete, ...(phase === "notes" ? { maxCharacters: noteLimit } : {}) }, signal, onText);
          checkAbort(signal);
          if (result.requests && result.requests > 1) requests += result.requests - 1;
          if (result.usage?.inputTokens !== undefined) inputTokens = (inputTokens ?? 0) + result.usage.inputTokens;
          if (result.usage?.outputTokens !== undefined) outputTokens = (outputTokens ?? 0) + result.usage.outputTokens;
          const text = result.text.trim();
          if (!text) throw new ProviderError("Summary response was empty");
          if (phase === "notes" && text.length > Math.floor(budget / 3)) throw new ProviderError("Intermediate summary exceeded its text budget");
          onText?.(text);
          emit({ ...progress, done: progress.done + 1, waiting: false });
          return text;
        } catch (error) {
          checkAbort(signal);
          if (receivedText) throw new ProviderError(`Summary interrupted. Your partial draft has been preserved. ${errorMessage(error)}`, false);
          const wait = Math.max(400, error instanceof ProviderError ? error.retryAfterMs : 0);
          if (attempt > 0 || !retryable(error) || wait > 5000) throw error;
          await delay(wait, signal);
        }
      }
    };
    const batches = pack(compactTranscript(cues, interval), budget);
    let text: string;
    if (batches.length === 1) {
      text = await call(batches[0]!, "final", { stage: "summarizing", done: 0, total: 1 });
    } else {
      const notes: string[] = [];
      for (const [index, batch] of batches.entries()) {
        notes.push(await call(batch, "notes", { stage: "summarizing", done: index, total: batches.length }));
      }
      let groups = pack(notes, budget);
      while (groups.length > 1) {
        const next: string[] = [];
        for (const [index, group] of groups.entries()) {
          next.push(await call(group, "notes", { stage: "merging", done: index, total: groups.length }));
        }
        const reduced = pack(next, budget);
        if (reduced.length >= groups.length) throw new Error("Summary notes could not be reduced within the LLM input budget");
        groups = reduced;
      }
      text = await call(groups[0]!, "final", { stage: "merging", done: 0, total: 1 });
    }
    return { text, source, complete, durationSec: media.durationSec, coveredSec: covered(ranges), ranges, cueCount: cues.length,
      provider: this.provider.id, requests, inputTokens, outputTokens, warnings: [...(transcript.warnings ?? [])].slice(0, 20) };
  }
}
