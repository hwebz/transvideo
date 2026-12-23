import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { resolve, join } from "node:path";
import { AsrCoordinator, AzureTtsProvider, DEFAULT_OPTIONS, LibreTranslateProvider, OpenAiAsrProvider,
  OpenAiTranslationProvider, OpenAiTtsProvider, NineRouterClient, TRANSLATION_STYLES, SourceRegistry, TranslationCoordinator, TranslationEngine,
  TtsCoordinator, VideoTextCache, encodeWav, exportVtt, scheduleDub,
  type AsrProvider, type AudioClip, type EventSink, type MediaRequest, type TranslatedCue,
  type TranslationProvider, type TtsProvider } from "../core/index.js";
import { createNineRouterFromEnv, FileCacheStorage, FfmpegMediaAdapter, FfmpegOpusEncoder, loadLocalEnv, nineRouterConfig, WavFileAdapter } from "./index.js";

const { values } = parseArgs({
  options: {
    input: { type: "string" }, captions: { type: "string" }, out: { type: "string", default: "output" },
    source: { type: "string", default: "auto" }, target: { type: "string", default: "vi" },
    style: { type: "string" }, voice: { type: "string" },
    "system-prompt": { type: "string" }, "system-prompt-file": { type: "string" },
    "list-styles": { type: "boolean", default: false }, "list-voices": { type: "boolean", default: false },
    "voice-provider": { type: "string" }, "preview-voice": { type: "boolean", default: false },
    "preview-text": { type: "string" }, "translate-text": { type: "string" },
    contextual: { type: "boolean", default: false }, live: { type: "boolean", default: false },
    "subtitles-only": { type: "boolean", default: false }, "no-cache": { type: "boolean", default: false },
    demo: { type: "boolean", default: false }, help: { type: "boolean", default: false },
    provider: { type: "string" }
  }
});

function usage(): void {
  console.log(`TransVideo Core runner

  npm run cli -- --demo --out output/demo
  npm run cli -- --captions movie.srt --target vi --subtitles-only
  npm run cli -- --input movie.mp4 --target vi --contextual
  npm run cli -- --provider 9router --input movie.mp4 --target vi --subtitles-only
  npm run cli -- --list-styles
  npm run cli -- --provider 9router --list-voices
  npm run cli -- --provider 9router --preview-voice --voice sarah
  npm run cli -- --provider 9router --input movie.mp4 --style streamer --voice sarah
  npm run cli -- --provider 9router --translate-text "Welcome to the show!" --style host --subtitles-only
  npm run cli -- --input https://example.com/live.m3u8 --live

Configure provider environment variables as documented in README.md.
--demo uses simulated services and writes demonstration audio, without network access.`);
}

function tone(seconds: number, frequency = 220): Float32Array {
  return Float32Array.from({ length: Math.round(seconds * 16000) }, (_, i) => 0.12 * Math.sin(i * frequency * 2 * Math.PI / 16000));
}

async function run(): Promise<void> {
  if (values.help) { usage(); return; }
  if (values.provider && values.provider !== "9router") throw new Error("Unknown provider option");
  loadLocalEnv();
  const env = process.env;
  if (values["list-styles"]) {
    console.table(TRANSLATION_STYLES.map(({ id, label, description }) => ({ id, label, description })));
    return;
  }
  if (values["list-voices"]) {
    const client = new NineRouterClient(nineRouterConfig());
    const voices = await client.listVoices({ provider: values["voice-provider"], language: values.target });
    console.table(voices.map(({ id, label, provider, source, language }) => ({ id, label, provider, language: language ?? "", source })));
    console.log(`${voices.length} choices. Pass a full voice ID with --voice; OpenRouter voice names can also be used with the configured model.`);
    return;
  }
  const voice = values.voice ? { id: values.voice } : DEFAULT_OPTIONS.voice;
  if (values["preview-voice"]) {
    const router = await createNineRouterFromEnv({ stt: false, llm: false, tts: true }, new AbortController().signal);
    const provider = router.tts!;
    const previewText = values["preview-text"]?.trim() || (values.target.startsWith("vi")
      ? "Xin chào, hôm nay chúng ta sẽ cùng tìm hiểu một điều thú vị về trí tuệ nhân tạo."
      : "Hello, today we will explore something interesting about artificial intelligence.");
    const started = performance.now();
    const asset = await provider.synthesize(previewText, { voice, language: values.target, rate: 1 }, new AbortController().signal);
    const out = resolve(values.out);
    await mkdir(out, { recursive: true });
    const path = join(out, asset.mimeType === "audio/wav" ? "voice-preview.wav" : "voice-preview.mp3");
    await writeFile(path, asset.bytes);
    console.log(JSON.stringify({ voice: provider.resolveVoice?.(voice) ?? voice.id, path,
      latencyMs: Math.round(performance.now() - started), durationSec: asset.durationSec }));
    return;
  }
  const directText = values["translate-text"]?.trim();
  if (values["translate-text"] !== undefined && !directText) throw new Error("Translation text is empty");
  if (!values.demo && !values.input && !values.captions && !directText) throw new Error("Specify --input, --captions, --translate-text or --demo");
  if (values.live && (values.captions || values.demo || directText)) throw new Error("--live requires a media input");
  if (directText && (values.input || values.captions || values.demo)) throw new Error("--translate-text is a standalone input");
  if (values["system-prompt"] !== undefined && values["system-prompt-file"]) throw new Error("Choose one custom system prompt input");
  const style = values.style ?? env.TRANSLATION_STYLE ?? DEFAULT_OPTIONS.style;
  const systemPrompt = values["system-prompt-file"] ? await readFile(resolve(values["system-prompt-file"]), "utf8")
    : values["system-prompt"] ?? env.TRANSLATION_SYSTEM_PROMPT;
  const asr: AsrProvider[] = [];
  const translation: TranslationProvider[] = [];
  const tts: TtsProvider[] = [];
  const registry = new SourceRegistry();
  registry.register(new WavFileAdapter());
  registry.register(new FfmpegMediaAdapter({ ffmpeg: env.FFMPEG_PATH, ffprobe: env.FFPROBE_PATH }));
  let request: MediaRequest;
  if (values.demo) {
    const samples = new Float32Array(8 * 16000);
    samples.set(tone(2.5), 16000);
    samples.set(tone(2, 300), 4 * 16000);
    request = { media: { id: "demo-pcm-v1", title: "Simulated speaking audio" },
      audio: { samples, sampleRate: 16000, startSec: 0 } };
    asr.push({ id: "demo-asr", async transcribe(_audio, options) {
      return { language: "en", segments: [{ start: 0, end: options.durationSec * 0.48, text: "Hello, welcome." },
        { start: options.durationSec * 0.52, end: options.durationSec, text: "This is a video translation demo." }] };
    } });
    translation.push({ id: "demo-translator", async translate({ cues }) {
      return { translations: cues.map(cue => ({ id: cue.id, text: cue.text.startsWith("Hello")
        ? "Xin chào, chào mừng bạn." : "Đây là bản minh họa dịch video." })) };
    } });
    tts.push({ id: "demo-tone", async synthesize(text) {
      const seconds = Math.max(0.6, text.length / 18);
      return { bytes: encodeWav({ samples: tone(seconds), sampleRate: 16000, startSec: 0 }),
        mimeType: "audio/wav", durationSec: seconds };
    } });
  } else {
    const remote = values.input && /^https?:\/\//i.test(values.input);
    const input = values.input ? (remote ? values.input : resolve(values.input)) : undefined;
    const captionPath = values.captions ? resolve(values.captions) : undefined;
    const hasCaptions = Boolean(captionPath || directText);
    if (directText) {
      const mediaId = createHash("sha256").update(directText).digest("hex");
      request = { media: { id: `text:${mediaId}` }, captions: [{ id: "text-0", start: 0,
        end: Math.max(2, directText.length / 14), text: directText }] };
    } else {
      const identityPath = input ?? captionPath!;
      const revision = remote ? "" : `:${(await stat(identityPath)).mtimeMs}`;
      const captionRevision = captionPath && captionPath !== identityPath ? `:${(await stat(captionPath)).mtimeMs}` : "";
      const mediaId = createHash("sha256").update(identityPath + revision + captionRevision).digest("hex");
      request = { media: { id: mediaId, uri: input }, live: values.live,
        ...(captionPath ? { captions: await readFile(captionPath, "utf8") } : {}) };
    }
    if (values.provider === "9router") {
      const router = await createNineRouterFromEnv({ stt: Boolean(input) || !hasCaptions, llm: true, tts: !values["subtitles-only"] },
        new AbortController().signal);
      if (router.asr) asr.push(router.asr);
      if (router.translation) translation.push(router.translation);
      if (router.tts) tts.push(router.tts);
      console.log("9router models:", JSON.stringify(router.models));
    }
    if (env.ASR_MODEL) {
      asr.push(new OpenAiAsrProvider({
        model: env.ASR_MODEL, baseUrl: env.ASR_BASE_URL ?? "https://api.openai.com/v1",
        apiKey: env.ASR_API_KEY ?? (env.ASR_BASE_URL ? undefined : env.OPENAI_API_KEY),
        timestamps: env.ASR_TIMESTAMPS === "chunk" || env.ASR_MODEL === "gpt-transcribe" ? "chunk" : "segments"
      }));
    }
    if (env.TRANSLATION_MODEL) translation.push(new OpenAiTranslationProvider({
      model: env.TRANSLATION_MODEL, baseUrl: env.TRANSLATION_BASE_URL ?? "https://api.openai.com/v1",
      apiKey: env.TRANSLATION_API_KEY ?? (env.TRANSLATION_BASE_URL ? undefined : env.OPENAI_API_KEY)
    }));
    if (env.LIBRETRANSLATE_URL) translation.push(new LibreTranslateProvider({
      baseUrl: env.LIBRETRANSLATE_URL, apiKey: env.LIBRETRANSLATE_API_KEY
    }));
    if (env.AZURE_TTS_URL && env.AZURE_TTS_KEY) tts.push(new AzureTtsProvider({
      baseUrl: env.AZURE_TTS_URL, apiKey: env.AZURE_TTS_KEY, voice: env.AZURE_TTS_VOICE
    }));
    if (env.TTS_MODEL) tts.push(new OpenAiTtsProvider({
      model: env.TTS_MODEL, baseUrl: env.TTS_BASE_URL ?? "https://api.openai.com/v1",
      apiKey: env.TTS_API_KEY ?? (env.TTS_BASE_URL ? undefined : env.OPENAI_API_KEY)
    }));
    if (!translation.length) throw new Error("Configure a translation provider (TRANSLATION_MODEL or LIBRETRANSLATE_URL)");
    if (!hasCaptions && !asr.length) throw new Error("Audio input requires a configured ASR_MODEL");
    if (!values["subtitles-only"] && !tts.length) throw new Error("Configure a TTS provider or pass --subtitles-only");
  }
  const engine = new TranslationEngine({ sources: registry,
    asr: new AsrCoordinator(asr, !values.demo && env.USE_OPUS === "1" ? new FfmpegOpusEncoder(env.FFMPEG_PATH) : undefined),
    translation: new TranslationCoordinator(translation), tts: new TtsCoordinator(tts),
    cache: new VideoTextCache(new FileCacheStorage(resolve(env.TRANSVIDEO_CACHE_DIR ?? ".transvideo-cache"))) });
  let cues: TranslatedCue[] = [];
  let clips: AudioClip[] = [];
  const emit: EventSink = event => {
    if (event.type === "progress") console.log(`${event.stage}: ${event.range.start.toFixed(1)}–${event.range.end.toFixed(1)}s`);
    if (event.type === "source") console.log(`Source: ${event.adapter} (${event.kind})`);
    if (event.type === "warning") console.warn(`${event.stage}: ${event.message}`);
    if (event.type === "dropped") console.warn(event.reason);
    if (event.type === "cues" && event.live) { cues.push(...event.cues); console.log(event.cues.map(c => c.translated).join(" ")); }
    if (event.type === "audio" && event.live) clips.push(...event.clips);
  };
  const session = await engine.open(request, {
    sourceLanguage: values.source, targetLanguage: values.demo ? "vi" : values.target,
    style, systemPrompt, translationMode: values.contextual ? "contextual" : "fast", coherentDialogue: !directText,
    dubbing: !values["subtitles-only"], voice,
    cache: !values["no-cache"] && !values.demo
  }, emit);
  const stop = () => session.stop();
  process.once("SIGINT", stop);
  try {
    if (session.kind === "vod") {
      const snapshot = await session.processAll();
      cues = [...snapshot.cues];
      clips = snapshot.clips;
      if (snapshot.completedWindows < snapshot.totalWindows) console.warn("Export contains a partial result");
    } else await session.run();
  } finally { process.removeListener("SIGINT", stop); }
  const output = resolve(values.out);
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "subtitles.vtt"), exportVtt(cues), "utf8");
  await writeFile(join(output, "cues.json"), JSON.stringify(cues, null, 2), "utf8");
  const timeline = scheduleDub(clips);
  const manifest = [];
  for (let i = 0; i < timeline.length; i++) {
    const entry = timeline[i]!;
    const extension = entry.clip.mimeType === "audio/wav" ? "wav" : entry.clip.mimeType === "audio/ogg" ? "ogg" : "mp3";
    const name = `clip-${String(i + 1).padStart(4, "0")}.${extension}`;
    await writeFile(join(output, name), entry.clip.bytes);
    const { bytes: _bytes, ...clip } = entry.clip;
    manifest.push({ ...clip, file: name, scheduledStart: entry.start, scheduledEnd: entry.end, playbackRate: entry.rate });
  }
  await writeFile(join(output, "dubbing.json"), JSON.stringify(manifest, null, 2));
  if (directText) console.log(cues.map(cue => cue.translated).join("\n"));
  console.log(`Wrote ${cues.length} cues and ${clips.length} ${values.demo ? "simulated" : "synthesized"} audio clips to ${output}`);
}

run().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
