import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { parseArgs } from "node:util";
import { AsrCoordinator, DEFAULT_OPTIONS, TranslationCoordinator, TranslationEngine, TtsCoordinator,
  duration, exportVtt, slicePcm, mergeCues, normalizeTranslationStyle, type AudioClip, type Cue, type EventSink, type LiveAudioSource,
  type TimingEvent, type TranslatedCue } from "../core/index.js";
import { createNineRouterFromEnv, FfmpegMediaAdapter, loadLocalEnv } from "./index.js";

const { values } = parseArgs({ options: {
  input: { type: "string" }, "source-url": { type: "string" }, title: { type: "string" },
  out: { type: "string", default: "output/9router-benchmark" }, source: { type: "string", default: "en" },
  target: { type: "string", default: "vi" }, seconds: { type: "string", default: "35" },
  "chunk-seconds": { type: "string", default: "4" }, tts: { type: "boolean", default: false },
  style: { type: "string" }, voice: { type: "string" },
  "system-prompt": { type: "string" }, "system-prompt-file": { type: "string" },
  "tts-smoke": { type: "boolean", default: false }, help: { type: "boolean", default: false }
} });

interface MeasuredTiming extends TimingEvent {
  wallMs: number;
  captureEndLatencyMs?: number;
}

function stats(values: number[]): { count: number; meanMs: number; medianMs: number; p95Ms: number; maxMs: number } | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]!;
  const middle = sorted.length % 2 ? sorted[Math.floor(sorted.length / 2)]!
    : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
  return { count: values.length, meanMs: Math.round(values.reduce((sum, n) => sum + n, 0) / values.length),
    medianMs: Math.round(middle), p95Ms: Math.round(percentile(0.95)), maxMs: Math.round(sorted.at(-1)!) };
}

async function main(): Promise<void> {
  if (values.help) {
    console.log("npm run benchmark:9router -- --input media.mp4 --seconds 35 --chunk-seconds 4 --source en --target vi [--style streamer] [--voice sarah] [--tts|--tts-smoke]");
    return;
  }
  if (!values.input) throw new Error("Provide a local media file or a direct media URL with --input");
  const seconds = Number(values.seconds);
  const maxChunkSec = Number(values["chunk-seconds"]);
  if (!Number.isFinite(seconds) || seconds <= 0 || !Number.isFinite(maxChunkSec) || maxChunkSec < 1)
    throw new Error("Invalid benchmark duration");
  loadLocalEnv();
  if (values["system-prompt"] !== undefined && values["system-prompt-file"]) throw new Error("Choose one custom system prompt input");
  const style = normalizeTranslationStyle(values.style ?? process.env.TRANSLATION_STYLE ?? DEFAULT_OPTIONS.style);
  const systemPrompt = values["system-prompt-file"] ? await readFile(resolve(values["system-prompt-file"]), "utf8")
    : values["system-prompt"] ?? process.env.TRANSLATION_SYSTEM_PROMPT;
  const voice = values.voice ? { id: values.voice } : DEFAULT_OPTIONS.voice;
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  try {
    const router = await createNineRouterFromEnv({ stt: true, llm: true, tts: values.tts || values["tts-smoke"] }, controller.signal);
    const adapter = new FfmpegMediaAdapter({ ffmpeg: process.env.FFMPEG_PATH, ffprobe: process.env.FFPROBE_PATH, realtime: true });
    const input = /^https?:\/\//i.test(values.input) ? values.input : resolve(values.input);
    const media = { id: "9router-latency-benchmark", uri: input, title: values.title, sourceLanguage: values.source };
    const open = await adapter.open({ media, live: true }, controller.signal);
    if (open?.kind !== "live-audio") throw new Error("Could not open live PCM source");
    const frames: { end: number; arrival: number }[] = [];
    let capturedSec = 0;
    let captureStartedAt: number | undefined;
    const source: LiveAudioSource = { ...open, async *frames(signal) {
      for await (const original of open.frames(signal)) {
        if (original.startSec >= seconds) break;
        const frame = original.startSec + duration(original) > seconds
          ? slicePcm(original, original.startSec, seconds) : original;
        const end = frame.startSec + duration(frame);
        const arrival = performance.now();
        captureStartedAt ??= arrival;
        capturedSec = end;
        frames.push({ end, arrival });
        yield frame;
        if (end >= seconds - 1 / frame.sampleRate) break;
      }
    } };
    const timings: MeasuredTiming[] = [];
    const transcript: Cue[] = [], translated: TranslatedCue[] = [], clips: AudioClip[] = [];
    const warnings: string[] = [], drops: string[] = [];
    const start = performance.now();
    const emit: EventSink = event => {
      if (event.type === "timing") {
        const now = performance.now();
        const capture = event.range && event.stage.startsWith("live-") ? frames.find(frame => frame.end >= event.range!.end - 0.0001) : undefined;
        timings.push({ ...event, wallMs: now - start, captureEndLatencyMs: capture ? now - capture.arrival : undefined });
        if (["stt-request", "translation-request", "tts-request", "live-translation"].includes(event.stage))
          console.log(`[${((now - start) / 1000).toFixed(2)}s] #${event.sequence ?? "-"} ${event.stage}: ${Math.round(event.elapsedMs)}ms (${event.outcome})`);
      } else if (event.type === "transcript") transcript.push(...event.cues);
      else if (event.type === "cues") translated.push(...event.cues);
      else if (event.type === "audio") clips.push(...event.clips);
      else if (event.type === "warning") { warnings.push(`${event.stage}: ${event.message}`); console.warn(warnings.at(-1)); }
      else if (event.type === "dropped") { drops.push(event.reason); console.warn(event.reason); }
    };
    const engine = new TranslationEngine({
      asr: new AsrCoordinator([router.asr!]),
      translation: new TranslationCoordinator([router.translation!]),
      tts: new TtsCoordinator(router.tts ? [router.tts] : [])
    });
    console.log("9router models:", JSON.stringify(router.models));
    console.log(`Paced capture, max ${seconds}s, VAD maximum ${maxChunkSec}s, ${values.source} → ${values.target}`);
    const session = await engine.open({ media, source, live: true }, {
      sourceLanguage: values.source, targetLanguage: values.target, cache: false,
      dubbing: values.tts, liveVad: { maxChunkSec }, translationMode: "fast", style, systemPrompt, voice
    }, emit, controller.signal);
    if (session.kind !== "live") throw new Error("Unexpected benchmark session kind");
    await session.run(controller.signal);
    const pipelineWallMs = performance.now() - start;
    const output = resolve(values.out);
    await mkdir(output, { recursive: true });
    let ttsSmoke: { elapsedMs: number; durationSec?: number; outcome: string; error?: string } | undefined;
    if (values["tts-smoke"] && router.tts && !controller.signal.aborted) {
      const first = translated.find(cue => cue.quality === "translated" && cue.translated.trim());
      if (first) {
        const began = performance.now();
        try {
          const asset = await router.tts.synthesize(first.translated, {
            language: values.target, voice, rate: 1
          }, controller.signal);
          ttsSmoke = { elapsedMs: Math.round(performance.now() - began), durationSec: asset.durationSec, outcome: "ok" };
          await writeFile(join(output, asset.mimeType === "audio/wav" ? "tts-smoke.wav" : "tts-smoke.mp3"), asset.bytes);
        } catch (error) {
          ttsSmoke = { elapsedMs: Math.round(performance.now() - began), outcome: "error", error: error instanceof Error ? error.message : String(error) };
        }
        console.log("TTS smoke test:", JSON.stringify(ttsSmoke));
      }
    }
    const clipFiles = [];
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i]!;
      const filename = `live-dub-${i + 1}.${clip.mimeType === "audio/wav" ? "wav" : "mp3"}`;
      await writeFile(join(output, filename), clip.bytes);
      const { bytes: _, ...metadata } = clip;
      clipFiles.push({ ...metadata, file: filename });
    }
    const records = mergeCues([], transcript);
    const translations = mergeCues([], translated);
    await writeFile(join(output, "transcript.vtt"), exportVtt(records));
    await writeFile(join(output, "translated.vtt"), exportVtt(translations));
    await writeFile(join(output, "cues.json"), JSON.stringify({ transcript: records, translated: translations, clips: clipFiles }, null, 2));
    const metric = (stage: TimingEvent["stage"], property: "elapsedMs" | "captureEndLatencyMs" = "elapsedMs") =>
      stats(timings.filter(t => t.stage === stage && t.outcome === "ok" &&
        (!stage.startsWith("live-") || (t.cueCount ?? 0) > 0))
        .flatMap(t => typeof t[property] === "number" ? [t[property]!] : []));
    const sttRequests = timings.filter(t => t.stage === "stt-request" && t.outcome === "ok");
    const submittedAudioSec = sttRequests.reduce((sum, t) => sum + (t.audioDurationSec ?? 0), 0);
    const sttComputeMs = sttRequests.reduce((sum, t) => sum + t.elapsedMs, 0);
    const firstStage = (stage: TimingEvent["stage"]) => timings.find(t => t.stage === stage &&
      t.outcome === "ok" && (t.cueCount ?? 0) > 0)?.wallMs;
    const summary = {
      models: router.models, sourceUrl: values["source-url"], title: values.title,
      style, customSystemPrompt: Boolean(systemPrompt?.trim()), voice: router.tts?.resolveVoice?.(voice),
      capturedSeconds: Number(capturedSec.toFixed(3)), maxChunkSec, pipelineWallMs: Math.round(pipelineWallMs),
      firstFrameArrivalMs: captureStartedAt === undefined ? undefined : Math.round(captureStartedAt - start),
      firstTranscriptMs: firstStage("live-transcript"), firstTranslationMs: firstStage("live-translation"),
      sttSubmittedAudioSec: Number(submittedAudioSec.toFixed(3)),
      sttRealTimeFactor: submittedAudioSec > 0 ? sttComputeMs / (submittedAudioSec * 1000) : undefined,
      chunks: timings.filter(t => t.stage === "live-chunk").length,
      transcribedCues: records.length, translatedCues: translations.filter(cue => cue.quality === "translated").length,
      sttRequest: metric("stt-request"), llmRequest: metric("translation-request"),
      chunkToTranscript: metric("live-transcript"), chunkToTranslation: metric("live-translation"),
      captureEndToTranscript: metric("live-transcript", "captureEndLatencyMs"),
      captureEndToTranslation: metric("live-translation", "captureEndLatencyMs"),
      ttsRequest: metric("tts-request"), captureEndToVoice: metric("live-voice", "captureEndLatencyMs"),
      ttsSmoke, warnings, droppedChunks: drops.length
    };
    await writeFile(join(output, "benchmark.json"), JSON.stringify({ summary, timings, drops }, null, 2));
    const table = Object.entries({ "STT request": summary.sttRequest, "LLM request": summary.llmRequest,
      "VAD chunk → transcript": summary.chunkToTranscript, "VAD chunk → translation": summary.chunkToTranslation,
      "Capture end → transcript": summary.captureEndToTranscript, "Capture end → translation": summary.captureEndToTranslation,
      "TTS request": summary.ttsRequest, "Capture end → voice": summary.captureEndToVoice })
      .filter((row): row is [string, NonNullable<ReturnType<typeof stats>>] => Boolean(row[1]));
    const chunkTable = timings.filter(t => t.stage === "live-chunk").map(chunk => {
      const own = timings.filter(t => t.sequence === chunk.sequence);
      const value = (stage: TimingEvent["stage"], property: "elapsedMs" | "captureEndLatencyMs") => {
        const observations = own.filter(t => t.stage === stage && t.outcome === "ok" && t[property] !== undefined);
        return observations.length ? Math.round(observations.reduce((sum, t) => sum + t[property]!, 0)) : "—";
      };
      return `| ${(chunk.sequence ?? 0) + 1} | ${chunk.range?.start.toFixed(2)}–${chunk.range?.end.toFixed(2)} | ${value("stt-request", "elapsedMs")} | ${value("translation-request", "elapsedMs")} | ${value("live-transcript", "captureEndLatencyMs")} | ${value("live-translation", "captureEndLatencyMs")} |`;
    });
    const report = [
      "# 9router real-time latency benchmark", "",
      `- Source: ${values.title ?? values.input}${values["source-url"] ? ` ([YouTube](${values["source-url"]}))` : ""}`,
      `- Captured ${summary.capturedSeconds}s of audio paced at playback speed, VAD max chunk ${maxChunkSec}s`,
      `- STT: ${router.models.stt}; LLM: ${router.models.llm}; TTS: ${router.models.tts ?? "disabled"}`,
      `- ${summary.chunks} chunks, ${summary.transcribedCues} transcript cues, ${summary.translatedCues} successful translated cues, ${summary.droppedChunks} dropped chunks`,
      `- Total pipeline wall time: ${summary.pipelineWallMs}ms`, "",
      `- First transcript: ${summary.firstTranscriptMs?.toFixed(0) ?? "unavailable"}ms; first translation: ${summary.firstTranslationMs?.toFixed(0) ?? "unavailable"}ms after run start`,
      `- STT request real-time factor: ${summary.sttRealTimeFactor?.toFixed(3) ?? "unavailable"} (total successful request time divided by submitted audio duration)`, "",
      "| Metric | Samples | Mean ms | Median ms | P95 ms | Max ms |",
      "|---|---:|---:|---:|---:|---:|",
      ...table.map(([name, row]) => `| ${name} | ${row.count} | ${row.meanMs} | ${row.medianMs} | ${row.p95Ms} | ${row.maxMs} |`),
      "", "Request latency measures provider round trips. Chunk latency starts when VAD releases a chunk. Capture-end latency starts when the final PCM frame in that chunk reaches the core. These exclude the time spent speaking before the chunk ends, media download and frontend rendering. The P95 is a nearest-rank statistic over this sample.", "",
      ...(router.models.stt === "cx/transcribe" || router.models.stt === "codex/transcribe"
        ? ["The STT model returns text without native word or segment timestamps. Cue times are estimated from the audio chunk and its silence-compaction map.", ""] : []),
      "## Per-chunk timings", "",
      "| Chunk | Audio range (s) | STT request (ms) | LLM request (ms) | Capture end → STT (ms) | Capture end → translation (ms) |",
      "|---:|---|---:|---:|---:|---:|", ...chunkTable, "",
      ...(ttsSmoke ? [`TTS single-cue smoke test: ${ttsSmoke.outcome}, ${ttsSmoke.elapsedMs}ms${ttsSmoke.durationSec ? `, audio ${ttsSmoke.durationSec.toFixed(2)}s` : ""}.`, ""] : []),
      ...warnings.map(warning => `- Warning: ${warning}`),
      "", "Raw per-request and per-chunk timings are in benchmark.json. Transcriptions and translations are in the two VTT files."
    ];
    await writeFile(join(output, "benchmark.md"), report.join("\n"));
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.transcribedCues || !summary.translatedCues) process.exitCode = 2;
  } finally { process.removeListener("SIGINT", stop); }
}

main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
