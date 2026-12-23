import { decodeWav, duration, mp3Duration } from "./audio.js";
import { buildTranslationSystemPrompt } from "./styles.js";
import type { AsrProvider, EncodedAudio, Transcription, TranslationProvider, TranslationRequest, TranslationResponse, TtsProvider, Voice, VoiceOption } from "./types.js";
import { checkAbort, linkedAbort, ProviderError } from "./util.js";

export interface HttpProviderConfig {
  baseUrl: string;
  apiKey?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Explicitly enable plaintext HTTP for a trusted LAN-hosted inference service. */
  allowInsecureHttp?: boolean;
}

class HttpClient {
  readonly base: string;
  private readonly request: typeof fetch;
  constructor(private readonly config: HttpProviderConfig) {
    const url = new URL(config.baseUrl);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && (local || config.allowInsecureHttp)))) {
      throw new Error("Provider base URL must use HTTPS or an explicitly trusted HTTP service");
    }
    this.base = url.href.replace(/\/+$/, "");
    this.request = config.fetch ?? globalThis.fetch.bind(globalThis);
  }
  async post<T>(path: string, body: BodyInit, signal: AbortSignal, read: (response: Response) => Promise<T>,
    headers: Record<string, string> = {}): Promise<T> {
    return this.execute(path, { method: "POST", body, headers }, signal, read);
  }
  async getJson<T>(path: string, signal: AbortSignal): Promise<T> {
    return this.execute(path, { method: "GET" }, signal, response => response.json() as Promise<T>);
  }
  private async execute<T>(path: string, init: RequestInit, signal: AbortSignal, read: (response: Response) => Promise<T>): Promise<T> {
    checkAbort(signal);
    const link = linkedAbort(signal);
    const timer = setTimeout(() => link.controller.abort(), this.config.timeoutMs ?? 90000);
    try {
      const response = await this.request(`${this.base}${path}`, {
        ...init, signal: link.controller.signal, redirect: "error", credentials: "omit",
        headers: { ...init.headers, ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}) }
      });
      if (!response.ok) {
        const value = response.headers.get("retry-after");
        const seconds = value ? Number(value) : 0;
        await response.body?.cancel().catch(() => {});
        throw new ProviderError(`Provider HTTP ${response.status}`,
          response.status === 408 || response.status === 429 || response.status >= 500,
          Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : 0);
      }
      return await read(response);
    } catch (error) {
      checkAbort(signal);
      if (link.controller.signal.aborted) throw new ProviderError("Provider request timed out");
      throw error;
    } finally {
      clearTimeout(timer);
      link.dispose();
    }
  }
  json<T>(path: string, data: unknown, signal: AbortSignal): Promise<T> {
    return this.post(path, JSON.stringify(data), signal, response => response.json() as Promise<T>, { "Content-Type": "application/json" });
  }
}

export interface OpenAiModelConfig extends HttpProviderConfig { model: string; id?: string }
export interface OpenAiAsrConfig extends OpenAiModelConfig {
  /** Use "chunk" for newer text-only transcription APIs. Speech is timed to the submitted slice. */
  timestamps?: "segments" | "chunk";
  /** Some compatible gateways accept response_format but omit timestamp_granularities. */
  timestampGranularities?: boolean;
  maxAudioSec?: number;
}

/** Works with OpenAI's timestamp-capable Whisper endpoint and compatible self-hosted APIs. */
export class OpenAiAsrProvider implements AsrProvider {
  readonly id: string;
  readonly maxAudioSec?: number;
  private readonly client: HttpClient;
  constructor(private readonly config: OpenAiAsrConfig) {
    this.client = new HttpClient(config);
    this.id = config.id ?? `asr:${this.client.base}:${config.model}`;
    this.maxAudioSec = config.maxAudioSec ?? (config.timestamps === "chunk" ? 8 : undefined);
  }
  async transcribe(audio: EncodedAudio, options: { language: string; durationSec: number }, signal: AbortSignal): Promise<Transcription> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(audio.bytes).buffer], { type: audio.mimeType }), `audio.${audio.extension}`);
    form.append("model", this.config.model);
    if (this.config.timestamps !== "chunk") {
      form.append("response_format", "verbose_json");
      if (this.config.timestampGranularities !== false) form.append("timestamp_granularities[]", "segment");
      if (options.language !== "auto") form.append("language", options.language.split("-")[0]!);
    }
    const data = await this.client.post<{ language?: string; languages?: { code: string }[]; text?: string;
      segments?: { start: number; end: number; text: string; speaker?: string }[] }>(
      "/audio/transcriptions", form, signal, async response => {
        const body = await response.text();
        try { return JSON.parse(body); }
        catch { return { text: body }; }
      });
    const segments = Array.isArray(data.segments) ? data.segments : data.text?.trim()
      ? [{ start: 0, end: options.durationSec, text: data.text }] : [];
    return { language: data.language ?? data.languages?.[0]?.code, segments: segments.filter(seg => Number.isFinite(seg.start) &&
      Number.isFinite(seg.end) && seg.end > seg.start && typeof seg.text === "string") };
  }
}

export class OpenAiTranslationProvider implements TranslationProvider {
  readonly id: string;
  readonly supportsSystemPrompt = true;
  private readonly client: HttpClient;
  constructor(private readonly config: OpenAiModelConfig) {
    this.client = new HttpClient(config);
    this.id = config.id ?? `translation:${this.client.base}:${config.model}`;
  }
  async translate(request: TranslationRequest, signal: AbortSignal): Promise<TranslationResponse> {
    const liveCompact = Boolean(request.compactResponse || (request.live && request.contextBudget === "compact"));
    const payload = liveCompact ? {
      sourceLanguage: request.sourceLanguage,
      targetLanguage: request.targetLanguage,
      ...(request.context.length ? { context: request.context.map(cue => ({ text: cue.text, translated: cue.translated })) } : {}),
      cues: request.cues.map(cue => ({ id: cue.id, text: cue.text, ...(cue.speaker ? { speaker: cue.speaker } : {}) }))
    } : {
      sourceLanguage: request.sourceLanguage,
      targetLanguage: request.targetLanguage, context: request.context,
      profile: request.profile, sourceContext: request.sourceContext,
      cues: request.cues.map(cue => ({ id: cue.id, text: cue.text, speaker: cue.speaker,
        ...(request.coherentDialogue ? { start: cue.start, end: cue.end,  } : {}) }))
    };
    const response = await this.client.json<{ choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number } }>("/chat/completions", {
      model: this.config.model,
      messages: [
        { role: "system", content: buildTranslationSystemPrompt(request.style, request.systemPrompt, request.coherentDialogue, liveCompact) },
        { role: "user", content: JSON.stringify(payload) }
      ]
    }, signal);
    const content = response.choices?.[0]?.message?.content;
    if (!content) throw new ProviderError("Translation response was empty");
    let result: TranslationResponse;
    try {
      result = JSON.parse(content.trim().replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\s*\x60{3}$/, ""));
    } catch {
      throw new ProviderError("Translation response was not valid JSON");
    }
    if (!Array.isArray(result.translations)) throw new ProviderError("Translation response has no rows");
    return { translations: result.translations.filter(row => typeof row?.id === "string" && typeof row.text === "string")
      .map(row => ({ id: row.id, text: row.text, dubText: typeof row.dubText === "string" ? row.dubText : undefined })),
      profile: result.profile && typeof result.profile === "object" ? result.profile : undefined,
      usage: response.usage ? { inputTokens: response.usage.prompt_tokens ?? response.usage.input_tokens,
        outputTokens: response.usage.completion_tokens ?? response.usage.output_tokens } : undefined };
  }
}

/** LibreTranslate can be self-hosted for a local, free translation service. */
export class LibreTranslateProvider implements TranslationProvider {
  readonly id: string;
  readonly supportsSystemPrompt = false;
  private readonly client: HttpClient;
  constructor(private readonly config: HttpProviderConfig & { id?: string }) {
    this.client = new HttpClient({ ...config, apiKey: undefined });
    this.id = config.id ?? `libretranslate:${this.client.base}`;
  }
  async translate(request: TranslationRequest, signal: AbortSignal): Promise<TranslationResponse> {
    const result = await this.client.json<{ translatedText?: string | string[] }>("/translate", {
      q: request.cues.map(cue => cue.text), source: request.sourceLanguage.split("-")[0],
      target: request.targetLanguage.split("-")[0], format: "text",
      ...(this.config.apiKey ? { api_key: this.config.apiKey } : {})
    }, signal);
    const rows = Array.isArray(result.translatedText) ? result.translatedText : [result.translatedText];
    return { translations: request.cues.flatMap((cue, i) =>
      typeof rows[i] === "string" ? [{ id: cue.id, text: rows[i]! }] : []) };
  }
}

export interface BrowserTranslatorInstance {
  translate(text: string, options?: { signal: AbortSignal }): Promise<string>;
  destroy?(): void;
}

export interface BrowserTranslatorApi {
  availability(options: { sourceLanguage: string; targetLanguage: string }): Promise<string>;
  create(options: { sourceLanguage: string; targetLanguage: string; signal?: AbortSignal }): Promise<BrowserTranslatorInstance>;
}

/** The host supplies the browser's Translator API and, optionally, language detection.
 * The host may pre-download language packs from a user gesture.
 */
export class BrowserTranslatorProvider implements TranslationProvider {
  readonly id = "browser-on-device";
  readonly supportsSystemPrompt = false;
  constructor(private readonly api: BrowserTranslatorApi,
    private readonly detect?: (text: string, signal: AbortSignal) => Promise<string>) {}
  async translate(request: TranslationRequest, signal: AbortSignal): Promise<TranslationResponse> {
    checkAbort(signal);
    const sourceLanguage = request.sourceLanguage === "auto"
      ? await this.detect?.(request.cues.map(cue => cue.text).join("\n"), signal) : request.sourceLanguage;
    if (!sourceLanguage || sourceLanguage === "auto") throw new ProviderError("On-device translation needs a source language", false);
    const pair = { sourceLanguage, targetLanguage: request.targetLanguage };
    if (sourceLanguage === request.targetLanguage)
      return { translations: request.cues.map(cue => ({ id: cue.id, text: cue.text })) };
    const availability = await this.api.availability(pair);
    checkAbort(signal);
    if (availability === "unavailable") throw new ProviderError("On-device language pair unavailable", false);
    const translator = await this.api.create({ ...pair, signal });
    try {
      const translations: TranslationResponse["translations"] = [];
      for (const cue of request.cues) {
        checkAbort(signal);
        translations.push({ id: cue.id, text: await translator.translate(cue.text, { signal }) });
      }
      return { translations };
    } finally { translator.destroy?.(); }
  }
}

export class OpenAiTtsProvider implements TtsProvider {
  readonly id: string;
  private readonly client: HttpClient;
  constructor(private readonly config: OpenAiModelConfig) {
    this.client = new HttpClient(config);
    this.id = config.id ?? `tts:${this.client.base}:${config.model}`;
  }
  resolveVoice(voice: Voice): string {
    return voice.providerVoices?.[this.id] ?? (voice.useProviderDefault || voice.id === "default" ? "alloy" : voice.id);
  }
  async synthesize(text: string, options: { voice: Voice; rate: number }, signal: AbortSignal) {
    const bytes = await this.client.post("/audio/speech", JSON.stringify({
      model: this.config.model, input: text,
      voice: this.resolveVoice(options.voice),
      speed: options.rate, response_format: "wav",
      ...(options.voice.instructions ? { instructions: options.voice.instructions } : {})
    }), signal, async response => new Uint8Array(await response.arrayBuffer()), { "Content-Type": "application/json" });
    return { bytes, mimeType: "audio/wav", durationSec: duration(decodeWav(bytes)) };
  }
}

function xml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** Official Azure Speech synthesis endpoint, with WAV output for exact timing. */
export class AzureTtsProvider implements TtsProvider {
  readonly id: string;
  private readonly client: HttpClient;
  constructor(private readonly config: HttpProviderConfig & { apiKey: string; id?: string; voice?: string }) {
    this.client = new HttpClient({ ...config, apiKey: undefined });
    this.id = config.id ?? `azure-tts:${this.client.base}`;
  }
  resolveVoice(voice: Voice): string {
    return voice.providerVoices?.[this.id] ?? (voice.useProviderDefault || voice.id === "default"
      ? this.config.voice ?? voice.id : voice.id);
  }
  async synthesize(text: string, options: { language: string; voice: Voice; rate: number }, signal: AbortSignal) {
    const voice = this.resolveVoice(options.voice);
    const locale = voice.match(/^[a-z]{2,3}-[A-Z]{2}/)?.[0] ?? options.language;
    const rate = Math.round((options.rate - 1) * 100);
    const body = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${xml(locale)}"><voice name="${xml(voice)}"><prosody rate="${rate >= 0 ? "+" : ""}${rate}%">${xml(text)}</prosody></voice></speak>`;
    const bytes = await this.client.post("/cognitiveservices/v1", body, signal,
      async response => new Uint8Array(await response.arrayBuffer()), {
        "Ocp-Apim-Subscription-Key": this.config.apiKey,
        "Content-Type": "application/ssml+xml",
        "X-Microsoft-OutputFormat": "riff-24khz-16bit-mono-pcm"
      });
    return { bytes, mimeType: "audio/wav", durationSec: duration(decodeWav(bytes)) };
  }
}

export interface NineRouterConfig extends HttpProviderConfig {
  sttModel?: string;
  llmModel?: string;
  /** 9router voice/model identifier, including provider and voice when required. */
  ttsModel?: string;
  sttTimestamps?: "auto" | "segments" | "chunk";
}

export interface NineRouterModel {
  id: string;
  owned_by?: string;
  kind?: string;
  name?: string;
}

export interface VoiceCatalogRequest {
  provider?: string;
  language?: string;
}

// Published OpenRouter voice names for ElevenLabs' speech models. Some 9router
// versions do not expose a voice-list endpoint for OpenRouter.
const OPENROUTER_ELEVENLABS_VOICES = [
  "george", "sarah", "adam", "alice", "bella", "bill", "brian", "callum", "charlie", "chris",
  "daniel", "eric", "harry", "jessica", "laura", "liam", "lily", "matilda", "river", "roger", "will"
];
const GATEWAY_VOICE_PROVIDERS = new Set(["elevenlabs", "el", "edge-tts", "deepgram", "inworld", "local-device"]);

function voiceLabel(id: string): string {
  const name = id.split("/").at(-1) ?? id;
  return name.length ? name[0]!.toUpperCase() + name.slice(1) : id;
}

export class NineRouterClient {
  private readonly client: HttpClient;
  constructor(private readonly config: NineRouterConfig) {
    this.client = new HttpClient(config);
  }
  async models(kind: "stt" | "llm" | "tts", signal: AbortSignal): Promise<NineRouterModel[]> {
    const response = await this.client.getJson<{ data?: NineRouterModel[] }>(
      kind === "llm" ? "/models" : `/models/${kind}`, signal);
    return Array.isArray(response.data) ? response.data.filter(model => typeof model.id === "string") : [];
  }
  async listVoices(options: VoiceCatalogRequest = {}, signal = new AbortController().signal): Promise<VoiceOption[]> {
    const models = await this.models("tts", signal);
    const catalog = new Map<string, VoiceOption>();
    const accepts = (provider: string) => !options.provider || options.provider === provider;
    const add = (voice: VoiceOption) => {
      if (accepts(voice.provider) && !catalog.has(voice.id)) catalog.set(voice.id, voice);
    };
    const configured = this.config.ttsModel?.trim();
    if (configured) {
      const base = models.filter(model => configured === model.id || configured.startsWith(model.id + "/"))
        .sort((a, b) => b.id.length - a.id.length)[0];
      add({ id: configured, label: base?.id !== configured ? voiceLabel(configured) : base.name ?? configured,
        provider: configured.split("/")[0]!, modelId: base?.id, source: "configured" });
    }
    const providers = new Set<string>();
    for (const model of models) {
      const provider = model.id.split("/")[0]!;
      if (!accepts(provider)) continue;
      providers.add(provider);
      add({ id: model.id, label: model.name ?? model.id, provider, modelId: model.id, source: "gateway" });
      if (model.id.startsWith("openrouter/elevenlabs/")) {
        for (const name of OPENROUTER_ELEVENLABS_VOICES) {
          add({ id: `${model.id}/${name}`, label: voiceLabel(name), provider, modelId: model.id,
            ...(model.id.startsWith("openrouter/elevenlabs/eleven-v4") ? { language: "multilingual" } : {}),
            source: "documented" });
        }
      }
    }
    if (options.provider && GATEWAY_VOICE_PROVIDERS.has(options.provider)) providers.add(options.provider);
    const supported = [...providers].filter(provider => GATEWAY_VOICE_PROVIDERS.has(provider));
    const results = await Promise.all(supported.map(async provider => {
      const params = new URLSearchParams({ provider });
      if (options.language) params.set("lang", options.language);
      try {
        const response = await this.client.getJson<{ data?: Array<{ id?: string; model?: string; name?: string;
          display_name?: string; language?: string; lang?: string; gender?: string }> }>(`/audio/voices?${params}`, signal);
        const rows = Array.isArray(response.data) ? response.data : [];
        return rows.flatMap(row => {
          const id = row.model ?? (row.id ? `${provider}/${row.id}` : "");
          return id ? [{ id, label: row.name ?? row.display_name ?? voiceLabel(id), provider,
            language: row.language ?? row.lang, gender: row.gender, source: "gateway" as const }] : [];
        });
      } catch (error) {
        checkAbort(signal);
        // A gateway may list a TTS model while its provider has no voice-discovery endpoint.
        // The model entries and configured choices remain useful.
        return [];
      }
    }));
    for (const voices of results) for (const voice of voices) add(voice);
    return [...catalog.values()];
  }
  async createProviders(requirements: { stt: boolean; llm: boolean; tts: boolean },
    signal: AbortSignal): Promise<{ asr?: AsrProvider; translation?: TranslationProvider; tts?: TtsProvider; models: { stt?: string; llm?: string; tts?: string } }> {
    const select = async (kind: "stt" | "llm" | "tts", explicit?: string): Promise<string> => {
      if (explicit?.trim()) return explicit.trim();
      const models = await this.models(kind, signal);
      const model = kind === "llm"
        ? models.find(m => m.id === "Daily") ?? models.find(m => m.owned_by === "combo") ?? models[0]
        : models[0];
      if (!model) throw new Error(`9router has no configured ${kind.toUpperCase()} model`);
      return model.id;
    };
    const [stt, llm, tts] = await Promise.all([
      requirements.stt ? select("stt", this.config.sttModel) : undefined,
      requirements.llm ? select("llm", this.config.llmModel) : undefined,
      requirements.tts ? select("tts", this.config.ttsModel) : undefined
    ]);
    // The Codex OAuth transcription route exposes text/JSON only, even when a caller
    // prefers segment timestamps. Use short acoustic anchors to retain useful timing.
    const codexTextOnly = stt === "cx/transcribe" || stt === "codex/transcribe";
    const timestampMode = codexTextOnly ? "chunk" : this.config.sttTimestamps === "auto" || !this.config.sttTimestamps
      ? "segments" : this.config.sttTimestamps;
    return {
      models: { stt, llm, tts },
      asr: stt ? new OpenAiAsrProvider({ ...this.config, id: `9router:stt:${stt}`, model: stt,
        timestamps: timestampMode, timestampGranularities: false,
        maxAudioSec: timestampMode === "chunk" ? 8 : undefined }) : undefined,
      translation: llm ? new OpenAiTranslationProvider({ ...this.config, id: `9router:llm:${llm}`, model: llm }) : undefined,
      tts: tts ? new NineRouterTtsProvider({ ...this.config, model: tts }) : undefined
    };
  }
}

/** 9router accepts a provider-qualified voice in the model field and returns native audio bytes. */
export class NineRouterTtsProvider implements TtsProvider {
  readonly id: string;
  private readonly client: HttpClient;
  constructor(private readonly config: HttpProviderConfig & { model: string }) {
    this.client = new HttpClient(config);
    this.id = `9router:tts:${config.model}`;
  }
  resolveVoice(voice: Voice): string {
    const mapped = voice.providerVoices?.[this.id] ?? voice.providerVoices?.["9router"];
    if (mapped) return mapped;
    const selected = voice.id.trim();
    if (voice.useProviderDefault || !selected || selected === "default") return this.config.model;
    if (selected.includes("/")) return selected;
    const parts = this.config.model.split("/");
    // OpenRouter routes encode provider, author, model, then voice.
    if (parts[0] === "openrouter" && parts.length >= 3) return [...parts.slice(0, 3), selected].join("/");
    // Voice-only providers have no separate model component.
    if (["edge-tts", "google-tts", "local-device", "deepgram"].includes(parts[0] ?? "")) return `${parts[0]}/${selected}`;
    return [...parts.slice(0, 2), selected].join("/");
  }
  async synthesize(text: string, options: { voice: Voice; rate: number }, signal: AbortSignal) {
    const { bytes, mimeType } = await this.client.post("/audio/speech", JSON.stringify({
      model: this.resolveVoice(options.voice), input: text, speed: options.rate
    }), signal, async response => ({ bytes: new Uint8Array(await response.arrayBuffer()),
      mimeType: response.headers.get("content-type")?.split(";")[0] ?? "" }), { "Content-Type": "application/json" });
    if (bytes.length >= 4 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF")
      return { bytes, mimeType: "audio/wav", durationSec: duration(decodeWav(bytes)) };
    if (mimeType.includes("mp3") || mimeType.includes("mpeg") || (bytes[0] === 0x49 && bytes[1] === 0x44) || bytes[0] === 0xff)
      return { bytes, mimeType: "audio/mpeg", durationSec: mp3Duration(bytes) };
    throw new ProviderError(`9router returned an unsupported audio format (${mimeType || "unknown"})`, false);
  }
}
