import type { Cue, TimeRange, TimingEvent, TranslatedCue } from "../../src/core/index.js";

export const CONFIG_KEY = "tv-core-config";
export const KEY_KEY = "tv-core-api-key";
export const RUN_KEY = "tv-core-run";

export interface DemoConfig {
  endpoint: string;
  sttModel: string;
  llmModel: string;
  ttsModel: string;
  voiceId: string;
  sourceLanguage: string;
  targetLanguage: string;
  style: string;
  systemPrompt: string;
  dubbing: boolean;
  bilingual: boolean;
  mode: "auto" | "audio" | "captions" | "live";
  /** Version 1 audio meant immediate tab capture. */
  version: number;
  chunkSec: number;
}

export const DEFAULT_CONFIG: DemoConfig = {
  endpoint: "http://localhost:20128/v1",
  sttModel: "cx/transcribe", llmModel: "Daily",
  ttsModel: "openrouter/elevenlabs/eleven-v4-turbo/brian", voiceId: "default",
  sourceLanguage: "auto", targetLanguage: "vi", style: "general", systemPrompt: "",
  dubbing: false, bilingual: true, mode: "auto", chunkSec: 4, version: 2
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
  value.version = 2;
  value.chunkSec = Math.max(2, Math.min(8, Number(value.chunkSec) || 4));
  if (!value.sourceLanguage || !value.targetLanguage) throw new Error("Choose source and target languages");
  return value;
}

export type RunStatus = "idle" | "starting" | "running" | "stopping" | "stopped" | "complete" | "error";
export interface DisplayCue {
  id: string;
  start: number;
  end: number;
  text: string;
  translated: string;
  provider: string;
  quality: TranslatedCue["quality"];
}

export interface RunState {
  runId: string | null;
  tabId: number | null;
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
  | { type: "message"; message: string };

export type Result<T = unknown> = { ok: true; value?: T } | { ok: false; error: string };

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
  mediaUrls: string[];
}

export interface VideoClock {
  timeSec: number;
  paused: boolean;
  seeking: boolean;
  playbackRate: number;
  seekId: number;
}
