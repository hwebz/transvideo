export interface Media {
  /** Stable identity supplied by the platform, including a part/revision if appropriate. */
  id: string;
  title?: string;
  uri?: string;
  durationSec?: number;
  sourceLanguage?: string;
}

export interface Cue {
  id: string;
  start: number;
  end: number;
  text: string;
  speaker?: string;
}

export interface TranslatedCue extends Cue {
  translated: string;
  dubText?: string;
  provider: string;
  /** Source fallback is displayable but must not be persisted as a translation. */
  quality: "translated" | "source";
  /** False if a plain machine translation fallback could not apply the requested style. */
  styleApplied?: boolean;
}

export interface PcmAudio {
  /** Mono floating-point PCM, with samples in [-1, 1]. */
  samples: Float32Array;
  sampleRate: number;
  /** Time of the first sample in the source timeline, in seconds. */
  startSec: number;
}

export interface AudioAsset {
  bytes: Uint8Array;
  mimeType: string;
  durationSec: number;
}

export interface AudioClip extends AudioAsset {
  id: string;
  cueIds: string[];
  start: number;
  end: number;
  provider: string;
  voice: string;
}

export interface Voice {
  id: string;
  useProviderDefault?: boolean;
  providerVoices?: Record<string, string>;
  instructions?: string;
}

export interface VoiceOption {
  id: string;
  label: string;
  provider: string;
  modelId?: string;
  language?: string;
  gender?: string;
  source: "gateway" | "documented" | "configured";
}

export interface StoryProfile {
  summary?: string;
  genre?: string;
  characters?: Record<string, string>;
  terms?: Record<string, string>;
}

export interface CaptionSource {
  kind: "captions";
  media: Media & { durationSec: number };
  readCues(signal: AbortSignal): Promise<Cue[]>;
}

export interface VodAudioSource {
  kind: "vod-audio";
  media: Media & { durationSec: number };
  read(startSec: number, endSec: number, signal: AbortSignal): Promise<PcmAudio>;
}

export interface LiveAudioSource {
  kind: "live-audio";
  media: Media;
  frames(signal: AbortSignal): AsyncIterable<PcmAudio>;
}

export interface LiveCaptionSource {
  kind: "live-captions";
  media: Media;
  /** Emit finalized captions with source-relative times. Interim UI belongs to the platform. */
  cues(signal: AbortSignal): AsyncIterable<Cue>;
}

export type MediaSource = CaptionSource | VodAudioSource | LiveAudioSource | LiveCaptionSource;
export type VodSource = CaptionSource | VodAudioSource;
export type LiveSource = LiveAudioSource | LiveCaptionSource;

export interface MediaRequest {
  media: Media;
  captions?: unknown;
  captionFormat?: "srt" | "vtt" | "youtube-json3" | "bilibili-json" | "youtube-xml" | "cues";
  /** Alternative direct media/CDN URLs for the same video. */
  candidateUris?: string[];
  audio?: PcmAudio;
  /** Platform capture, resolved stream or other custom source. */
  source?: MediaSource;
  live?: boolean;
}

export interface SourceAdapter {
  id: string;
  priority: number;
  supports(request: MediaRequest): boolean;
  open(request: MediaRequest, signal: AbortSignal): Promise<MediaSource | undefined>;
}

export interface Transcription {
  /** Segment timestamps are relative to the supplied audio, starting at zero. */
  segments: Omit<Cue, "id">[];
  language?: string;
}

export interface EncodedAudio {
  bytes: Uint8Array;
  mimeType: string;
  extension: string;
}

export interface AudioEncoder {
  encode(audio: PcmAudio, signal: AbortSignal): Promise<EncodedAudio>;
}

export interface AsrProvider {
  id: string;
  /** Text-only transcription engines can request small timestamp anchor slices. */
  maxAudioSec?: number;
  transcribe(audio: EncodedAudio, options: { language: string; durationSec: number; title?: string }, signal: AbortSignal): Promise<Transcription>;
}

export interface TranslationRequest {
  cues: readonly Cue[];
  /** A small repair request can omit optional profile and dubbing fields. */
  compactResponse?: boolean;
  sourceLanguage: string;
  targetLanguage: string;
  style: string;
  systemPrompt?: string;
  context: readonly TranslatedCue[];
  profile?: StoryProfile;
  /** Read-only source dialogue surrounding the cues that need translation. */
  sourceContext?: {
    before: readonly Cue[];
    after: readonly Cue[];
    otherCues?: readonly Cue[];
    title?: string;
  };
  coherentDialogue?: boolean;
  contextBudget?: "compact" | "balanced";
  /** True when translating streaming live chunks where low latency is prioritized. */
  live?: boolean;
}

export interface TranslationResponse {
  translations: { id: string; text: string; dubText?: string }[];
  profile?: StoryProfile;
  usage?: { inputTokens?: number; outputTokens?: number };
}

export interface TranslationProvider {
  /** Include model/configuration identity if it affects output. */
  id: string;
  supportsSystemPrompt?: boolean;
  translate(request: TranslationRequest, signal: AbortSignal): Promise<TranslationResponse>;
}

export interface TtsProvider {
  id: string;
  resolveVoice?(voice: Voice): string;
  synthesize(text: string, options: { language: string; voice: Voice; rate: number }, signal: AbortSignal): Promise<AudioAsset>;
}

export interface EngineOptions {
  sourceLanguage: string;
  targetLanguage: string;
  style: string;
  systemPrompt?: string;
  translationMode: "fast" | "contextual";
  /** Sentence-aware cue grouping and wider bilingual context, independent of VOD window size. */
  coherentDialogue?: boolean;
  contextBudget?: "compact" | "balanced";
  dubbing: boolean;
  voice: Voice;
  speechRate: number;
  pronunciation: Record<string, string>;
  lookaheadSec?: number;
  /** Optional small opening window and rolling windows for synchronized playback. */
  vodOpeningSec?: number;
  vodWindowSec?: number;
  vodOverlapSec?: number;
  strictVodReady?: boolean;
  /** Allow isolated untranslated cues to play with original audio after recovery attempts. */
  allowSourceFallback?: boolean;
  cache: boolean;
  liveVad?: import("./audio.js").VadOptions;
}

export const DEFAULT_OPTIONS: EngineOptions = {
  sourceLanguage: "auto",
  targetLanguage: "vi",
  style: "general",
  translationMode: "fast",
  dubbing: true,
  voice: { id: "alloy", useProviderDefault: true },
  speechRate: 1,
  pronunciation: {},
  cache: true
};

export interface TimeRange { start: number; end: number }

export type PipelineEvent =
  | { type: "source"; media: Media; kind: MediaSource["kind"]; adapter: string }
  | { type: "progress"; stage: "asr" | "translation" | "tts" | "cache"; range: TimeRange }
  | { type: "cues"; cues: TranslatedCue[]; live: boolean }
  | { type: "audio"; clips: AudioClip[]; live: boolean }
  | { type: "voice-changed"; voice: Voice }
  | { type: "transcript"; cues: Cue[]; live: boolean; sequence: number }
  | TimingEvent
  | { type: "warning"; stage: string; message: string }
  | { type: "state"; state: "running" | "paused" | "idle" | "complete" | "stopped" }
  | { type: "dropped"; reason: string };

export type EventSink = (event: PipelineEvent) => void;

export interface TimingEvent {
  type: "timing";
  stage: "stt-request" | "translation-request" | "tts-request" | "live-chunk" | "live-transcript" | "live-translation" | "live-voice";
  elapsedMs: number;
  outcome: "ok" | "error" | "partial";
  range?: TimeRange;
  provider?: string;
  sequence?: number;
  audioDurationSec?: number;
  cueCount?: number;
  inputTokens?: number;
  outputTokens?: number;
}
