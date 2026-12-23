import type { Cue, Media, SummaryProgress, SummaryTranscript, TimeRange, TimingEvent, TranslatedCue, VideoSummary } from "../../src/core/index.js";

export const CONFIG_KEY = "tv-core-config";
export const KEY_KEY = "tv-core-api-key";
export const RUN_KEY = "tv-core-run";
export const SUMMARY_KEY = "tv-core-summary";
export const TRANSCRIPT_KEY = "tv-core-transcript";
export const SUMMARY_TRANSCRIPT_KEY = "tv-core-summary-transcript";

export interface DemoConfig {
  endpoint: string;
  sttModel: string;
  llmModel: string;
  ttsModel: string;
  voiceId: string;
  sourceLanguage: string;
  targetLanguage: string;
  style: string;
  contextBudget: "compact" | "balanced";
  systemPrompt: string;
  summaryModel: string;
  summaryPrompt: string;
  summaryScope: "auto" | "captured";
  summaryCaptionProvider: "auto" | "local";
  dubbing: boolean;
  bilingual: boolean;
  mode: "auto" | "audio" | "captions" | "live";
  /** Version 1 audio meant immediate tab capture. */
  version: number;
  chunkSec: number;
  vadPauseSec: number;
}

export const DEFAULT_CONFIG: DemoConfig = {
  endpoint: "http://localhost:20128/v1",
  sttModel: "cx/transcribe", llmModel: "Daily",
  ttsModel: "openrouter/elevenlabs/eleven-v4-turbo/brian", voiceId: "default",
  sourceLanguage: "auto", targetLanguage: "vi", style: "general", systemPrompt: "", contextBudget: "compact",
  summaryModel: "", summaryPrompt: "", summaryScope: "auto", summaryCaptionProvider: "auto",
  dubbing: false, bilingual: true, mode: "auto", chunkSec: 2, vadPauseSec: 0.3, version: 2
};

export function normalizeConfig(config?: unknown): DemoConfig {
  const value = { ...DEFAULT_CONFIG, ...(config && typeof config === "object" ? config as Partial<DemoConfig> : {}) };
  value.endpoint = value.endpoint.trim().replace(/\/+$/, "");
  const endpoint = new URL(value.endpoint);
  if (endpoint.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("Enter the local 9router HTTP endpoint, e.g. http://localhost:20128/v1");
  }
  if ((config as Partial<DemoConfig> | undefined)?.version !== 2 && value.mode === "audio") value.mode = "auto";
  if (!["auto", "audio", "captions", "live"].includes(value.mode)) throw new Error("Invalid input mode");
  if (!["compact", "balanced"].includes(value.contextBudget)) value.contextBudget = DEFAULT_CONFIG.contextBudget;
  value.summaryModel = typeof value.summaryModel === "string" ? value.summaryModel.trim() : "";
  value.summaryPrompt = typeof value.summaryPrompt === "string" ? value.summaryPrompt.trim().slice(0, 4000) : "";
  if (value.summaryScope !== "captured") value.summaryScope = "auto";
  if (value.summaryCaptionProvider !== "local") value.summaryCaptionProvider = "auto";
  value.version = 2;
  value.chunkSec = Math.max(1.5, Math.min(8, Number(value.chunkSec) || DEFAULT_CONFIG.chunkSec));
  value.vadPauseSec = Math.max(0.2, Math.min(0.8, Number(value.vadPauseSec) || DEFAULT_CONFIG.vadPauseSec));
  if (!value.sourceLanguage || !value.targetLanguage) throw new Error("Choose source and target languages");
  return value;
}

export type RunStatus = "idle" | "starting" | "running" | "stopping" | "stopped" | "complete" | "error";
export interface DisplayCue {
  id: string;
  start: number;
  end: number;
  receivedAt?: number;
  text: string;
  translated: string;
  provider: string;
  quality: TranslatedCue["quality"];
}

export interface RunState {
  runId: string | null;
  tabId: number | null;
  frameId?: number;
  documentId?: string;
  playerIndex?: number;
  closedShadowPlayer?: boolean;
  playerHost?: string;
  playerType?: string;
  mediaProtocol?: string;
  prefetchFailure?: string;
  status: RunStatus;
  mode: DemoConfig["mode"];
  sourceKind?: "vod-captions" | "vod-audio" | "live-audio" | "live-captions";
  buffering?: boolean;
  readyRanges?: TimeRange[];
  readyAheadSec?: number;
  positionSec?: number;
  firstReadyMs?: number;
  activeVoiceCueIds?: string[];
  voiceStartOffsetsMs?: number[];
  voiceSourceOffsetsMs?: number[];
  voiceResumeOffsetsMs?: number[];
  bilingual: boolean;
  dubbing: boolean;
  title: string;
  startedAt: number;
  captureStartedAt?: number;
  updatedAt: number;
  transcript: string;
  pendingTranscript?: string;
  translation: string;
  subtitleQuality?: TranslatedCue["quality"];
  message: string;
  sttMs?: number;
  llmMs?: number;
  latencyMs?: number;
  ttsMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  translationRequests?: number;
  chunks: number;
  translatedCount: number;
  voicesStarted: number;
  voicesFinished: number;
  dropped: number;
  history: DisplayCue[];
  timings: TimingEvent[];
  warnings: string[];
  models?: { stt?: string; llm?: string; tts?: string };
}

export function emptyRun(): RunState {
  return { runId: null, tabId: null, status: "idle", mode: "auto", bilingual: true, dubbing: false,
    title: "", startedAt: 0, updatedAt: Date.now(), transcript: "", translation: "", message: "Ready",
    chunks: 0, translatedCount: 0, voicesStarted: 0, voicesFinished: 0, dropped: 0, history: [], timings: [], warnings: [] };
}

export interface TranscriptRecord {
  runId: string;
  tabId: number;
  pageUrl: string;
  frameId: number;
  documentId?: string;
  cues: Cue[];
  truncated: boolean;
}

export interface SummaryState {
  id: string | null;
  tabId: number | null;
  frameId?: number;
  documentId?: string;
  title: string;
  pageUrl?: string;
  source?: VideoSummary["source"];
  sourceDetail?: string;
  updatedAt?: number;
  requestStartedAt?: number;
  startedAt?: number;
  firstTextAt?: number;
  partialText?: string;
  textSequence?: number;
  status: "idle" | "running" | "complete" | "cancelled" | "error";
  message: string;
  progress?: SummaryProgress;
  result?: VideoSummary;
}

export function emptySummary(): SummaryState {
  return { id: null, tabId: null, title: "", status: "idle", message: "Summarize the active video's subtitles or speech." };
}

export interface SummaryJob {
  id: string;
  config: DemoConfig;
  apiKey: string;
  media: Media;
  discovery?: VideoDiscovery;
  captured?: SummaryTranscript;
  reuseRunId?: string;
  previous?: SummaryCheckpoint;
  fetched?: { media: Media; transcript: SummaryTranscript; provider: string };
}

export interface SummaryCheckpoint {
  tabId: number;
  pageUrl: string;
  frameId?: number;
  documentId?: string;
  media: Media;
  source: VideoSummary["source"];
  transcript: SummaryTranscript;
}

/** Only text, timing, and status metadata cross extension context boundaries. */
export type DemoEvent =
  | { type: "transcript"; cues: Cue[] }
  | { type: "cues"; cues: TranslatedCue[]; vod?: boolean }
  | { type: "timing"; timing: TimingEvent }
  | { type: "playback"; status: "started" | "finished" | "interrupted"; voice: string; cueIds?: string[]; offsetMs?: number; sourceOffsetMs?: number; resumed?: boolean }
  | { type: "buffer"; buffering: boolean; ranges: TimeRange[]; aheadSec: number; positionSec: number }
  | { type: "progress"; stage: string }
  | { type: "warning"; message: string }
  | { type: "dropped"; reason: string }
  | { type: "models"; models: RunState["models"] }
  | { type: "source"; protocol: string }
  | { type: "capture"; startedAt: number }
  | { type: "message"; message: string };

export type Result<T = unknown> = { ok: true; value?: T } | { ok: false; error: string };

export type VodStartResult =
  | { sourceKind: "vod-captions" | "vod-audio"; protocol?: string }
  | { failure: string };

export function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface VideoDiscovery {
  url: string;
  duration: number;
  position: number;
  sourceLanguage?: string;
  captions?: Cue[];
  captionPayload?: unknown;
  captionFormat?: "bilibili-json" | "vtt" | "youtube-json3";
  captionTracks?: { url: string; language?: string }[];
  mediaUrls: string[];
  manifestUrls?: string[];
  playerType?: string;
  protectedMedia?: boolean;
  audioLanguage?: string;
}

export interface VideoClock {
  timeSec: number;
  paused: boolean;
  seeking: boolean;
  playbackRate: number;
  seekId: number;
}
