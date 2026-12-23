import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import {
  parseCaptions, parseTimedYouTubeCaptions, groupDialogueCues, exportVtt, layoutSubtitle, LiveCaptionAssembler, encodeWav, decodeWav, compactSilence,
  restoreTimestamp, LiveVad, resample, duration, AsrCoordinator, TranslationCoordinator,
  TtsCoordinator, SourceRegistry, TranslationEngine, MemoryCacheStorage, VideoTextCache,
  ProviderError, planVodWindows, coverageAt, scheduleDub, PlaybackSynchronizer, LiveDubbingQueue,
  OpenAiAsrProvider, OpenAiTranslationProvider, OpenAiTtsProvider, LibreTranslateProvider,
  AzureTtsProvider, BrowserTranslatorProvider, NineRouterClient, NineRouterTtsProvider,
  mp3Duration, DEFAULT_OPTIONS, delay, TRANSLATION_STYLES, buildTranslationSystemPrompt, normalizeTranslationStyle,
  parseHlsPlaylist, createSegmentedVodSource
} from "../dist/core/index.js";
import { FileCacheStorage, WavFileAdapter, FfmpegMediaAdapter, FfmpegOpusEncoder } from "../dist/node/index.js";

const signal = () => new AbortController().signal;
const pcm = (secs, startSec = 0, sampleRate = 16000) => ({
  startSec, sampleRate, samples: Float32Array.from({ length: Math.round(secs * sampleRate) },
    (_, i) => 0.16 * Math.sin(2 * Math.PI * 500 * i / sampleRate))
});
const cue = (id, start, end, text = "Hello world") => ({ id, start, end, text });

test("HLS master, audio rendition, ranged initialization and discontinuity media timeline", () => {
  const master = parseHlsPlaylist(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Japanese",LANGUAGE="ja",DEFAULT=YES,URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=100000,AUDIO="a"
video/index.m3u8`, "https://example.test/master.m3u8");
  assert.equal(master.variants[0].audioGroup, "a");
  assert.equal(master.audio[0].url, "https://example.test/audio/index.m3u8");
  const playlist = parseHlsPlaylist(`#EXTM3U
#EXT-X-MAP:URI="media.mp4",BYTERANGE="20@0"
#EXT-X-KEY:METHOD=NONE
#EXTINF:2.5,
#EXT-X-BYTERANGE:100@20
media.mp4
#EXT-X-DISCONTINUITY
#EXTINF:1.25,
#EXT-X-BYTERANGE:50
media.mp4
#EXT-X-ENDLIST`, "https://example.test/audio/index.m3u8");
  assert.equal(playlist.durationSec, 3.75);
  assert.equal(playlist.finite, true);
  assert.equal(playlist.encrypted, false);
  assert.deepEqual(playlist.segments[1].range, { offset: 120, length: 50 });
  assert.equal(playlist.segments[1].startSec, 2.5);
  assert.equal(playlist.segments[1].discontinuity, true);
  assert.equal(playlist.segments[1].init.range.length, 20);
  assert.equal(parseHlsPlaylist("#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n#EXT-X-ENDLIST", "https://example.test/").encrypted, true);
});

test("segmented VOD reads an exact future interval, reuses decoded segments and survives an aborted seek", async () => {
  const list = parseHlsPlaylist("#EXTM3U\n#EXTINF:2,\na.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:2,\nb.ts\n#EXT-X-ENDLIST",
    "https://example.test/index.m3u8");
  const reads = [];
  const source = createSegmentedVodSource({ id: "hls", durationSec: 4 }, list.segments, async (segment, sig) => {
    reads.push(segment.url);
    await delay(10, sig);
    return new Float32Array(32000).fill(segment.startSec ? 0.8 : 0.2);
  });
  const old = new AbortController();
  const stale = source.read(0, 1, old.signal);
  old.abort();
  const next = source.read(1.5, 2.5, signal());
  await assert.rejects(stale);
  const audio = await next;
  assert.equal(audio.samples.length, 16000);
  assert.equal(audio.startSec, 1.5);
  assert.ok(Math.abs(audio.samples[7999] - 0.2) < 0.001);
  assert.ok(Math.abs(audio.samples[8000] - 0.8) < 0.001);
  const before = reads.length;
  assert.equal((await source.read(2.5, 3.5, signal())).samples.length, 16000);
  assert.equal(reads.length, before);
});
const asset = seconds => ({ bytes: encodeWav(pcm(seconds)), mimeType: "audio/wav", durationSec: seconds });
const translate = (requests = []) => ({ id: "mock-translator", async translate(request) {
  requests.push(request);
  return { translations: request.cues.map(c => ({ id: c.id, text: `Dịch: ${c.text}` })) };
} });
const synth = (requests = []) => ({ id: "mock-tts", async synthesize(text, options) {
  requests.push({ text, options });
  return asset(0.5);
} });
const recognize = (calls = []) => ({ id: "mock-asr", async transcribe(audio, options) {
  calls.push({ audio, options });
  return { language: "en", segments: [{ start: 0, end: Math.min(options.durationSec, 0.6), text: "Hello" }] };
} });

test("caption formats, escaped output, layout and live caption finalization", () => {
  assert.deepEqual(parseCaptions("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n<b>Hello</b> &amp; bye"), [cue("caption-0", 1, 3, "Hello & bye")]);
  assert.equal(parseCaptions("1\n00:00:01,000 --> 00:00:02,000\nHi", "srt")[0].start, 1);
  assert.equal(parseCaptions({ events: [{ tStartMs: 1000, dDurationMs: 500, segs: [{ utf8: "Hi" }] }] })[0].end, 1.5);
  assert.equal(parseCaptions({ body: [{ from: 1, to: 2, content: "Hi" }] })[0].text, "Hi");
  assert.equal(parseCaptions('<transcript><text start="1.5" dur="2">Hello &amp; bye</text></transcript>')[0].end, 3.5);
  assert.match(exportVtt([cue("x", 1, 2, "<not markup>")]), /&lt;not markup&gt;/);
  const layout = layoutSubtitle(cue("x", 0, 10, "A long subtitle which should wrap into several readable lines"), 12, 2);
  assert.equal(layout[0].start, 0);
  assert.equal(layout.at(-1).end, 10);
  assert.ok(layout.every(group => group.lines.length <= 2 && group.lines.every(line => line.length <= 12)));
  assert.deepEqual(layoutSubtitle(cue("balanced", 0, 4, "aaaaaa bbbbbb cccccc dddddd"), 6, 3)
    .map(group => group.lines.length), [2, 2]);
  const captions = new LiveCaptionAssembler();
  assert.equal(captions.push({ text: "Hello", timeSec: 0 }).length, 0);
  const complete = captions.push({ text: "Hello again", timeSec: 0.2, final: true });
  assert.equal(complete[0].text, "Hello again");
  assert.equal(captions.push({ text: "Hello again", timeSec: 1, final: true }).length, 0);
});

test("YouTube word timestamps stitch sentences across overlapping display captions", () => {
  const cues = parseTimedYouTubeCaptions({ events: [
    { tStartMs: 200, dDurationMs: 4000, segs: [{ utf8: "Hello" }, { utf8: " world.", tOffsetMs: 400 }, { utf8: " This", tOffsetMs: 900 }] },
    { tStartMs: 1600, dDurationMs: 4000, segs: [{ utf8: "is" }, { utf8: " next.", tOffsetMs: 400 }] }
  ] });
  assert.deepEqual(cues.map(c => c.text), ["Hello world.", "This is next."]);
  assert.equal(cues[0].start, 0.2);
  assert.ok(cues[0].end <= cues[1].start);
  assert.deepEqual(planVodWindows(35, "fast", { vodOpeningSec: 10, vodWindowSec: 14, vodOverlapSec: 0 })
    .map(w => [w.readStart, w.readEnd]), [[0, 10], [10, 24], [24, 35]]);
});

test("coherent dialogue merges split thoughts, keeps speaker changes and provides context across VOD windows", async () => {
  const requests = [], spoken = [];
  const engine = new TranslationEngine({ asr: new AsrCoordinator([]),
    translation: new TranslationCoordinator([translate(requests)]), tts: new TtsCoordinator([synth(spoken)]) });
  const captions = [
    cue("intro", 0, 2, "Hello everyone."),
    cue("first", 2.1, 8.5, "I suspect 2027 will make everything in 2026"),
    cue("continuation", 8.6, 11, "look like a little warm-up act."),
    { ...cue("speaker-a", 12, 14, "If we consider"), speaker: "Alice" },
    { ...cue("speaker-b", 14.1, 16, "that is possible."), speaker: "Bob" },
    cue("later", 17, 19, "It really matters.")
  ];
  const grouped = groupDialogueCues(captions);
  assert.deepEqual(grouped.map(c => c.id), ["intro", "first", "speaker-a", "speaker-b", "later"]);
  assert.equal(grouped[1].start, 2.1);
  assert.equal(grouped[1].end, 11);
  assert.match(grouped[1].text, /2026 look like a little warm-up act/);
  const audioFragments = groupDialogueCues([
    cue("audio-1", 0, 3.1, "I'm an unemployed ex-big."),
    cue("audio-2", 3.1, 7.1, "Tech software engineer with 25 years of experience."),
    cue("audio-3", 7.13, 8, "So guys.")
  ], 12, 220, true);
  assert.equal(audioFragments.length, 2);
  assert.equal(audioFragments[0].end, 7.1);
  assert.match(audioFragments[0].text, /ex-big\. Tech software engineer/);
  const session = await engine.open({ media: { id: "whole-thought", title: "A year in AI", durationSec: 20 }, captions },
    { coherentDialogue: true, vodOpeningSec: 8, vodWindowSec: 8, strictVodReady: true, cache: false });
  const result = await session.processAll();
  assert.ok(result.cues.some(c => c.id === "first" && c.end === 11));
  assert.ok(!result.cues.some(c => c.id === "continuation"));
  assert.ok(result.readyRanges.some(range => range.end === 11));
  assert.ok(requests[0].sourceContext.after.some(c => c.id === "speaker-a"));
  assert.equal(requests[0].sourceContext.title, "A year in AI");
  assert.ok(requests[1].context.some(c => c.id === "first"));
  assert.ok(requests[1].context.some(c => c.id === "intro"));
  assert.ok(!requests[1].sourceContext.before.some(c => c.id === "intro"), "translated history is not duplicated in source context");
  assert.ok(spoken.some(item => item.text.includes("2026 look like a little warm-up act")));
  const count = requests.length;
  const seeked = await engine.open({ media: { id: "whole-thought-seek", title: "A year in AI", durationSec: 20 }, captions },
    { coherentDialogue: true, vodOpeningSec: 8, vodWindowSec: 8, strictVodReady: true, cache: false });
  await seeked.seek(13);
  assert.ok(requests.slice(count).some(request => request.sourceContext.before.some(c => c.id === "intro")));
});

test("coherent translation cache includes future dialogue and batch neighbors", async () => {
  const calls = [];
  const coordinator = new TranslationCoordinator([translate(calls)]);
  const options = { ...DEFAULT_OPTIONS, coherentDialogue: true, sourceLanguage: "en" };
  const fragment = [cue("a", 0, 3, "It was hard to get")];
  const firstContext = { before: [], after: [cue("b", 3, 5, "the job done.")], title: "Interview" };
  await coordinator.translate(fragment, options, [], undefined, signal(), undefined, firstContext);
  await coordinator.translate(fragment, options, [], undefined, signal(), undefined, firstContext);
  assert.equal(calls.length, 1);
  await coordinator.translate(fragment, options, [], undefined, signal(), undefined,
    { ...firstContext, after: [cue("b", 3, 5, "out of the room.")] });
  assert.equal(calls.length, 2);
  await coordinator.translate([...fragment, cue("b", 3, 5, "the job done.")], options, [], undefined, signal());
  await coordinator.translate([...fragment, cue("b", 3, 5, "out of the room.")], options, [], undefined, signal());
  assert.equal(calls.length, 4);
});

test("synchronized VOD commits the opening window while the next translation is still pending", async () => {
  let releaseSecond, firstReady;
  const second = new Promise(resolve => { releaseSecond = resolve; });
  const ready = new Promise(resolve => { firstReady = resolve; });
  const engine = new TranslationEngine({ asr: new AsrCoordinator([]),
    translation: new TranslationCoordinator([{ id: "delayed-next", async translate({ cues }) {
      if (cues[0]?.id === "b") await second;
      return { translations: cues.map(c => ({ id: c.id, text: "Dịch: " + c.text })) };
    } }]), tts: new TtsCoordinator([synth()]) });
  const session = await engine.open({ media: { id: "opening-ready", durationSec: 20 },
    captions: [cue("a", 0, 2), cue("b", 11, 13, "Second")] },
    { vodOpeningSec: 10, vodWindowSec: 10, strictVodReady: true, cache: false },
    event => { if (event.type === "audio" && event.clips.some(clip => clip.cueIds.includes("a"))) firstReady(); });
  const processing = session.processAll();
  try {
    await Promise.race([ready, delay(500, signal()).then(() => { throw new Error("Opening window did not commit"); })]);
    assert.equal(coverageAt(session.snapshot().readyRanges, 0), 10);
  } finally { releaseSecond(); }
  assert.equal((await processing).completedWindows, 2);
});

test("synchronized audio prefetch reads the next window while the opening translation is pending", async () => {
  let release, nextRead;
  const translating = new Promise(resolve => { release = resolve; });
  const readNext = new Promise(resolve => { nextRead = resolve; });
  const source = { kind: "vod-audio", media: { id: "audio-prefetch", durationSec: 16, sourceLanguage: "en" },
    async read(start, end) {
      if (start === 8) nextRead();
      return pcm(end - start, start);
    } };
  const engine = new TranslationEngine({ asr: new AsrCoordinator([recognize()]),
    translation: new TranslationCoordinator([{ id: "prefetch-test", async translate({ cues }) {
      if (cues[0]?.start < 8) await translating;
      return { translations: cues.map(c => ({ id: c.id, text: "Dịch: " + c.text })) };
    } }]), tts: new TtsCoordinator([synth()]) });
  const session = await engine.open({ media: source.media, source },
    { vodOpeningSec: 8, vodWindowSec: 8, vodOverlapSec: 0, strictVodReady: true, cache: false });
  const work = session.processAll();
  try {
    await Promise.race([readNext, delay(500, signal()).then(() => { throw new Error("Audio lookahead did not start"); })]);
    assert.equal(session.snapshot().completedWindows, 0);
  } finally { release(); }
  assert.equal((await work).completedWindows, 2);
});

test("WAV roundtrip, rate conversion, silence compaction and timestamp restoration", () => {
  const original = pcm(1, 0, 48000);
  const decoded = decodeWav(encodeWav(original));
  assert.equal(decoded.sampleRate, 48000);
  assert.equal(duration(resample(decoded)), 1);
  assert.ok(Math.abs(decoded.samples[5] - original.samples[5]) < 0.0001);
  const samples = new Float32Array(6 * 16000);
  samples.set(pcm(1).samples, 16000);
  samples.set(pcm(1).samples, 4 * 16000);
  const compact = compactSilence({ samples, sampleRate: 16000, startSec: 10 });
  assert.equal(compact.offsets.length, 2);
  assert.ok(duration(compact.audio) < 3);
  assert.ok(restoreTimestamp(compact.offsets[1].compactStart, compact.offsets) > 13.7);
  assert.ok(restoreTimestamp(compact.offsets[0].compactEnd, compact.offsets, "end") < 12.3);
  assert.equal(compactSilence({ samples: new Float32Array(16000), sampleRate: 16000, startSec: 0 }).offsets.length, 0);
});

test("VAD uses speech bursts, silence and flush on end of capture", () => {
  const vad = new LiveVad();
  const frames = [];
  for (let i = 0; i < 20; i++) {
    const frame = i < 3 || i > 12 ? { samples: new Float32Array(1600), startSec: i / 10, sampleRate: 16000 } : pcm(0.1, i / 10);
    frames.push(...vad.push(frame));
  }
  frames.push(...vad.flush());
  assert.equal(frames.length, 1);
  assert.ok(frames[0].startSec <= 0.3);
  assert.ok(duration(frames[0]) >= 1);
});

test("ASR skips silence, restores absolute time, splits failed slices and limits text-only requests", async () => {
  const calls = [];
  const provider = { id: "split", async transcribe(_audio, opts) {
    calls.push(opts.durationSec);
    if (opts.durationSec > 5) throw new ProviderError("timeout");
    return { segments: [{ start: 0, end: 0.5, text: "speech" }] };
  } };
  const asr = new AsrCoordinator([provider]);
  assert.deepEqual((await asr.recognize({ samples: new Float32Array(20000), sampleRate: 16000, startSec: 3 }, { id: "test" }, "auto", signal())).cues, []);
  assert.equal(calls.length, 0);
  const result = await asr.recognize(pcm(8, 10), { id: "test" }, "auto", signal());
  assert.equal(result.complete, true);
  assert.equal(result.cues.length, 2);
  assert.equal(result.cues[0].start, 10);
  assert.ok(result.cues[1].start >= 14);
  const limitedCalls = [];
  const limited = new AsrCoordinator([{ ...recognize(limitedCalls), maxAudioSec: 3 }]);
  await limited.recognize(pcm(7), { id: "test" }, "auto", signal());
  assert.ok(limitedCalls.length >= 3 && limitedCalls.every(call => call.options.durationSec <= 3.001));
});

test("partial translation fallback retains IDs and successful rows; synthesis fallback selects a provider", async () => {
  const seen = [];
  const translation = new TranslationCoordinator([{ id: "partial", async translate({ cues }) {
    return { translations: [{ id: cues[0].id, text: "Bonjour" }] };
  } }, { id: "fallback", async translate({ cues }) {
    seen.push(...cues.map(c => c.id));
    return { translations: cues.map(c => ({ id: c.id, text: "Salut" })) };
  } }]);
  const result = await translation.translate([cue("a", 0, 1), cue("b", 1, 2)], DEFAULT_OPTIONS, [], undefined, signal());
  assert.deepEqual(seen, ["b"]);
  assert.deepEqual(result.cues.map(c => c.provider), ["partial", "fallback"]);
  const calls = [];
  const tts = new TtsCoordinator([{ id: "broken", async synthesize() { throw new ProviderError("invalid key", false); } }, synth(calls)]);
  const voice = {};
  const clips = await tts.synthesize(result.cues, DEFAULT_OPTIONS, voice, signal());
  assert.equal(clips.length, 2);
  assert.equal(voice.preferred, "mock-tts");
  assert.equal(calls.length, 2);
  const oneProvider = new TranslationCoordinator([{ id: "single", async translate({ cues }) {
    return { translations: [{ id: cues[0].id, text: "Bonjour" }] };
  } }]);
  const repaired = await oneProvider.translate([cue("a", 0, 1), cue("b", 1, 2)], DEFAULT_OPTIONS, [], undefined, signal());
  assert.ok(repaired.cues.every(c => c.quality === "translated"));
});

test("Vietnamese style presets and custom system guidance isolate translation cache entries", async () => {
  for (const name of ["Chuyên nghiệp", "Báo chí", "Dẫn chương trình", "Streamer", "Boy phố hài hước", "Diễn giả"])
    assert.ok(TRANSLATION_STYLES.some(preset => preset.label === name));
  assert.equal(normalizeTranslationStyle("Boy phố hài hước"), "street-humor");
  assert.equal(normalizeTranslationStyle("Dẫn chương trình"), "host");
  const prompt = buildTranslationSystemPrompt("Báo chí", "Giữ nguyên tên sản phẩm.");
  assert.match(prompt, /văn phong báo chí/);
  assert.match(prompt, /Giữ nguyên tên sản phẩm/);
  assert.match(prompt, /every input cue ID/);
  assert.match(prompt, /valid JSON object/);
  const requests = [];
  const provider = { id: "prompt-aware", supportsSystemPrompt: true, async translate(request) {
    requests.push(request);
    return { translations: request.cues.map(cue => ({ id: cue.id, text: `Dịch ${request.style} ${request.systemPrompt ?? ""}` })) };
  } };
  const coordinator = new TranslationCoordinator([provider]);
  const cues = [cue("a", 0, 2)];
  const config = { ...DEFAULT_OPTIONS, style: "Chuyên nghiệp", systemPrompt: "Use formal terms." };
  const a = await coordinator.translate(cues, config, [], undefined, signal());
  await coordinator.translate(cues, { ...config, style: "professional" }, [], undefined, signal());
  assert.equal(requests.length, 1, "equivalent style labels share a RAM cache");
  const b = await coordinator.translate(cues, { ...config, systemPrompt: "Use casual terms." }, [], undefined, signal());
  const c = await coordinator.translate(cues, { ...config, style: "streamer" }, [], undefined, signal());
  assert.equal(requests.length, 3);
  assert.notEqual(a.cues[0].translated, b.cues[0].translated);
  assert.notEqual(a.cues[0].translated, c.cues[0].translated);
  assert.equal(requests[0].systemPrompt, "Use formal terms.");
  assert.equal(a.cues[0].styleApplied, true);
});

test("styled translation prefers LLM and avoids persisting a plain fallback", async () => {
  const calls = [];
  const plain = { id: "plain", supportsSystemPrompt: false, async translate(request) {
    calls.push(request);
    return { translations: request.cues.map(cue => ({ id: cue.id, text: "Plain translation" })) };
  } };
  const styled = { id: "styled", supportsSystemPrompt: true, async translate(request) {
    calls.push(request);
    return { translations: request.cues.map(cue => ({ id: cue.id, text: "Styled translation" })) };
  } };
  const options = { ...DEFAULT_OPTIONS, style: "host", systemPrompt: "Use audience-friendly language." };
  const result = await new TranslationCoordinator([plain, styled]).translate([cue("a", 0, 1)],
    options, [], undefined, signal());
  assert.equal(result.cues[0].provider, "styled");
  assert.equal(calls.length, 1);
  const events = [];
  const storage = new MemoryCacheStorage();
  const engine = new TranslationEngine({ asr: new AsrCoordinator([]),
    translation: new TranslationCoordinator([plain]), tts: new TtsCoordinator([]), cache: new VideoTextCache(storage) });
  const session = await engine.open({ media: { id: "styled-fallback" }, captions: [cue("a", 0, 1)] },
    { ...options, dubbing: false }, event => events.push(event));
  const snapshot = await session.processAll();
  assert.equal(snapshot.cues[0].quality, "translated");
  assert.equal(snapshot.cues[0].styleApplied, false);
  assert.equal(calls.at(-1).style, "general");
  assert.equal(calls.at(-1).systemPrompt, undefined);
  assert.equal((await storage.list()).length, 0);
  assert.ok(events.some(event => event.type === "warning" && event.message.includes("without the requested style")));
});

test("on-device translator uses the host API, destroys its instance, and can fall back", async () => {
  let destroyed = false;
  const provider = new BrowserTranslatorProvider({
    async availability() { return "available"; },
    async create(pair) {
      assert.equal(pair.sourceLanguage, "en");
      assert.equal(pair.targetLanguage, "vi");
      return { async translate(text) { return "Local: " + text; }, destroy() { destroyed = true; } };
    }
  }, async () => "en");
  const coordinator = new TranslationCoordinator([provider, translate()]);
  const output = await coordinator.translate([cue("a", 0, 1)], DEFAULT_OPTIONS, [], undefined, signal());
  assert.equal(output.cues[0].translated, "Local: Hello world");
  assert.equal(destroyed, true);
  const unavailable = new BrowserTranslatorProvider({ async availability() { return "unavailable"; },
    async create() { throw new Error("unexpected"); } });
  const fallback = await new TranslationCoordinator([unavailable, translate()]).translate([cue("a", 0, 1)],
    { ...DEFAULT_OPTIONS, sourceLanguage: "en" }, [], undefined, signal());
  assert.equal(fallback.cues[0].provider, "mock-translator");
});

test("source registry prefers captions and lazily fails over to alternate media URLs", async () => {
  const registry = new SourceRegistry();
  registry.register({ id: "remote", priority: 40, supports: r => !!r.media.uri, async open(request) {
    return { kind: "vod-audio", media: { ...request.media, durationSec: 10 },
      async read(start, end) {
        if (request.media.uri.includes("broken")) throw new Error("CDN expired");
        return pcm(end - start, start);
      } };
  } });
  const captions = await registry.resolve({ media: { id: "x", uri: "https://broken.example" }, captions: [cue("a", 0, 1)] }, signal());
  assert.equal(captions.source.kind, "captions");
  const { source } = await registry.resolve({ media: { id: "x", uri: "https://broken.example" }, candidateUris: ["https://good.example"] }, signal());
  assert.equal(duration(await source.read(1, 2, signal())), 1);
});

test("VOD rolling horizon, full export, text-only cache reuse across voice choices", async () => {
  const translations = [], tts = [], asr = [];
  const deps = { asr: new AsrCoordinator([recognize(asr)]), translation: new TranslationCoordinator([translate(translations)]),
    tts: new TtsCoordinator([synth(tts)]), cache: new VideoTextCache(new MemoryCacheStorage()) };
  const engine = new TranslationEngine(deps);
  const request = { media: { id: "vod-1", durationSec: 150 }, captions: [
    cue("one", 0, 1), cue("two", 27, 28, "Next words"), cue("three", 80, 81, "Later"),
    cue("four", 140, 141, "Finally")
  ] };
  const first = await engine.open(request, { lookaheadSec: 30 });
  const nearStart = await first.advanceTo(0);
  assert.equal(nearStart.completedWindows, 2);
  assert.equal(nearStart.cues.length, 2);
  assert.equal(asr.length, 0);
  assert.ok(coverageAt(nearStart.readyRanges, 0) >= 30);
  const all = await first.processAll();
  assert.equal(all.completedWindows, all.totalWindows);
  assert.equal(all.cues.length, 4);
  assert.equal(all.clips.length, 4);
  const count = translations.length;
  const again = await engine.open(request, { voice: { id: "another" } });
  assert.equal((await again.processAll()).cues.length, 4);
  assert.equal(translations.length, count, "voice changes reuse the persistent text");
  assert.ok(tts.some(req => req.options.voice.id === "another"));
  const switched = await first.setVoice({ id: "third-voice" });
  assert.equal(switched.cues.length, 4);
  assert.ok(switched.clips.every(clip => clip.voice === "third-voice"));
  assert.equal(translations.length, count, "in-session voice switching retains translated text");
  const styled = await engine.open(request, { dubbing: false, style: "professional", systemPrompt: "Use precise wording." });
  await styled.processAll();
  assert.ok(translations.length > count, "style and prompt select a different persistent cache");
  const styleCount = translations.length;
  const changedPrompt = await engine.open(request, { dubbing: false, style: "professional", systemPrompt: "Use business terminology." });
  await changedPrompt.processAll();
  assert.ok(translations.length > styleCount);
  assert.equal(planVodWindows(160, "contextual").length, 1);
  assert.deepEqual(planVodWindows(220, "contextual").map(w => [w.start, w.end]), [[0, 50], [50, 150], [150, 220]]);
});

test("seek aborts obsolete processing before it can commit", async () => {
  const seen = [];
  let started;
  const began = new Promise(resolve => { started = resolve; });
  const translation = { id: "slow", async translate({ cues }, sig) {
    if (cues[0]?.id === "early") { started(); await delay(1000, sig); }
    return { translations: cues.map(c => ({ id: c.id, text: "Translated" })) };
  } };
  const engine = new TranslationEngine({ asr: new AsrCoordinator([]),
    translation: new TranslationCoordinator([translation]), tts: new TtsCoordinator([]) });
  const session = await engine.open({ media: { id: "seek", durationSec: 150 },
    captions: [cue("early", 0, 1), cue("late", 105, 106)] }, { dubbing: false, lookaheadSec: 10 }, event => {
    if (event.type === "cues") seen.push(...event.cues.map(c => c.id));
  });
  const old = session.advanceTo(0);
  await began;
  const result = await session.seek(104);
  await old;
  assert.ok(result.cues.some(c => c.id === "late"));
  assert.ok(!seen.includes("early"));
});

test("switching voices cancels obsolete VOD synthesis without retranslation", async () => {
  const requests = [], commits = [];
  let signalOld;
  let started;
  const began = new Promise(resolve => { started = resolve; });
  const provider = { id: "voice", async synthesize(_text, options, sig) {
    if (options.voice.id === "old") {
      signalOld = sig;
      started();
      await delay(1000, sig);
    }
    return asset(0.5);
  } };
  const engine = new TranslationEngine({ asr: new AsrCoordinator([]), translation: new TranslationCoordinator([translate(requests)]),
    tts: new TtsCoordinator([provider]) });
  const session = await engine.open({ media: { id: "voice-switch" }, captions: [cue("a", 0, 1)] },
    { voice: { id: "old" } }, event => { if (event.type === "audio") commits.push(...event.clips); });
  const previous = session.processAll();
  await began;
  const result = await session.setVoice({ id: "new" });
  await previous;
  assert.equal(signalOld.aborted, true);
  assert.equal(requests.length, 1);
  assert.equal(result.clips[0].voice, "new");
  assert.ok(commits.every(clip => clip.voice === "new"));
});

test("VOD overlaps next-window translation with TTS while committing voice in order", async () => {
  const order = [];
  const engine = new TranslationEngine({
    asr: new AsrCoordinator([]),
    translation: new TranslationCoordinator([{ id: "translation", async translate({ cues }) {
      order.push("translate-" + cues[0].id);
      return { translations: cues.map(c => ({ id: c.id, text: "translated " + c.id })) };
    } }]),
    tts: new TtsCoordinator([{ id: "voice", async synthesize(text, _options, sig) {
      order.push("start-" + text);
      await delay(text.endsWith("a") ? 45 : 5, sig);
      order.push("done-" + text);
      return asset(0.2);
    } }])
  });
  const session = await engine.open({ media: { id: "overlap", durationSec: 40 },
    captions: [cue("a", 0, 1), cue("b", 30, 31)] }, {}, event => {
    if (event.type === "audio") order.push("commit-" + event.clips[0]?.cueIds[0]);
  });
  await session.processAll();
  assert.ok(order.indexOf("translate-b") < order.indexOf("done-translated a"));
  assert.ok(order.indexOf("done-translated b") < order.indexOf("done-translated a"));
  assert.ok(order.indexOf("commit-a") < order.indexOf("commit-b"));
});

test("live capture ASR overlaps, outputs ordered captions, and never writes VOD cache", async () => {
  const events = [];
  const asrCalls = [];
  const provider = { id: "live", async transcribe(_audio, options, sig) {
    const index = asrCalls.length;
    asrCalls.push(index);
    await delay(index === 0 ? 60 : 5, sig);
    return { segments: [{ start: 0.1, end: Math.min(0.5, options.durationSec), text: `Line ${index}` }] };
  } };
  const storage = new MemoryCacheStorage();
  const engine = new TranslationEngine({ asr: new AsrCoordinator([provider]), translation: new TranslationCoordinator([translate()]),
    tts: new TtsCoordinator([synth()]), cache: new VideoTextCache(storage) });
  const source = { kind: "live-audio", media: { id: "stream" }, async *frames(sig) {
    for (let i = 0; i < 40; i++) {
      if (sig.aborted) break;
      const voiced = i >= 2 && i < 10 || i >= 20 && i < 28;
      yield voiced ? pcm(0.1, i / 10) : { samples: new Float32Array(1600), startSec: i / 10, sampleRate: 16000 };
    }
  } };
  const session = await engine.open({ media: source.media, source, live: true }, {}, event => events.push(event));
  await session.run();
  assert.equal(asrCalls.length, 2);
  assert.deepEqual(events.filter(e => e.type === "cues").flatMap(e => e.cues.map(c => c.text)), ["Line 0", "Line 1"]);
  assert.equal(events.filter(e => e.type === "audio").length, 2);
  assert.equal((await storage.list()).length, 0);
});

test("live voice changes discard the obsolete utterance and use the next selected voice", async () => {
  const clips = [];
  const engine = new TranslationEngine({ asr: new AsrCoordinator([]),
    translation: new TranslationCoordinator([translate()]), tts: new TtsCoordinator([{
      id: "voice", async synthesize(text, options, sig) {
        if (options.voice.id === "old") { session.setVoice({ id: "new" }); await delay(5, sig); }
        return asset(0.2);
      }
    }]) });
  const source = { kind: "live-captions", media: { id: "live-switch" }, async *cues() {
    yield cue("one", 0, 1, "Hello");
    yield cue("two", 1, 2, "Next line");
  } };
  const session = await engine.open({ media: source.media, source }, { voice: { id: "old" } },
    event => { if (event.type === "audio") clips.push(...event.clips); });
  await session.run();
  assert.equal(clips.length, 1);
  assert.equal(clips[0].voice, "new");
});

test("live session overlaps TTS with next translation while emitting audio in order", async () => {
  const order = [];
  const engine = new TranslationEngine({
    asr: new AsrCoordinator([]),
    translation: new TranslationCoordinator([{ id: "live-translate", async translate({ cues }) {
      order.push("translate-" + cues[0].id);
      return { translations: cues.map(c => ({ id: c.id, text: "translated " + c.id })) };
    } }]),
    tts: new TtsCoordinator([{ id: "live-voice", async synthesize(text, _options, sig) {
      order.push("tts-start-" + text);
      await delay(text.endsWith("one") ? 55 : 5, sig);
      order.push("tts-done-" + text);
      return asset(0.2);
    } }])
  });
  const source = { kind: "live-captions", media: { id: "live-overlap" }, async *cues() {
    yield cue("one", 0, 1, "First line");
    yield cue("two", 1, 2, "Second line");
  } };
  const session = await engine.open({ media: source.media, source }, { contextBudget: "compact" }, event => {
    if (event.type === "cues") order.push("cues-" + event.cues[0]?.id);
    if (event.type === "audio") order.push("audio-" + event.clips[0]?.cueIds[0]);
  });
  await session.run();
  assert.ok(order.indexOf("translate-two") < order.indexOf("tts-done-translated one"),
    `expected second translation before first TTS finished: ${order.join(", ")}`);
  assert.ok(order.indexOf("cues-two") < order.indexOf("tts-done-translated one"),
    `expected second subtitle before first TTS finished: ${order.join(", ")}`);
  assert.ok(order.indexOf("audio-one") < order.indexOf("audio-two"),
    `expected ordered audio emission: ${order.join(", ")}`);
});

test("compact live translation trims context to 4 cues, skips profile, and sends minimal payload", async () => {
  const seen = [];
  const engine = new TranslationEngine({
    asr: new AsrCoordinator([]),
    translation: new TranslationCoordinator([{ id: "compact-live", async translate(request) {
      seen.push(request);
      return {
        translations: request.cues.map(c => ({ id: c.id, text: "Dịch: " + c.text })),
        profile: { summary: "should be ignored in compact live" }
      };
    } }]),
    tts: new TtsCoordinator([])
  });
  const source = { kind: "live-captions", media: { id: "live-compact" }, async *cues() {
    for (let i = 0; i < 6; i++) yield cue(`c${i}`, i, i + 0.8, `Line ${i}`);
  } };
  const session = await engine.open({ media: source.media, source }, {
    dubbing: false, coherentDialogue: true, contextBudget: "compact"
  });
  await session.run();
  assert.equal(seen.length, 6);
  const last = seen.at(-1);
  assert.equal(last.live, true);
  assert.equal(last.contextBudget, "compact");
  assert.equal(last.profile, undefined);
  assert.equal(last.sourceContext, undefined);
  assert.ok(last.context.length <= 4);
  const compactPrompt = buildTranslationSystemPrompt("general", "", true, true);
  const fullPrompt = buildTranslationSystemPrompt("general", "", true, false);
  assert.ok(compactPrompt.length < fullPrompt.length);
  assert.match(compactPrompt, /omit profile/i);
  const sent = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    sent.push(body);
    const input = JSON.parse(body.messages.at(-1).content);
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      translations: input.cues.map(c => ({ id: c.id, text: "Chào" }))
    }) } }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const provider = new OpenAiTranslationProvider({
      baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: "k", model: "fast"
    });
    await provider.translate({
      cues: [cue("live-1", 1, 2, "Hello")],
      sourceLanguage: "en", targetLanguage: "vi", style: "general",
      context: [{ ...cue("prev", 0, 1, "Hi"), translated: "Chào", provider: "fast", quality: "translated" }],
      coherentDialogue: true, contextBudget: "compact", live: true
    }, signal());
    const userPayload = JSON.parse(sent[0].messages[1].content);
    assert.equal("profile" in userPayload, false);
    assert.equal("sourceContext" in userPayload, false);
    assert.equal("start" in userPayload.cues[0], false);
    assert.deepEqual(userPayload.context, [{ text: "Hi", translated: "Chào" }]);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("playback scheduler gates on buffer, ducks audio, stops on seek and supports live queue", async () => {
  const clip = { ...asset(2), id: "tts", cueIds: ["one"], provider: "test", voice: "v", start: 1, end: 3 };
  const scheduled = scheduleDub([clip]);
  const calls = [];
  const port = { setBuffering(hold) { calls.push(["hold", hold]); }, setOriginalGain(gain) { calls.push(["gain", gain]); },
    async playAudio(clip, offset, rate, sig) { calls.push(["play", clip.id, offset, rate, clip.voice]); await delay(20, sig); } };
  const player = new PlaybackSynchronizer(port);
  const snapshot = { cues: [], timeline: scheduled, readyRanges: [], durationSec: 10, dubbing: true };
  player.update(snapshot, { timeSec: 1, paused: false });
  assert.deepEqual(calls[0], ["hold", true]);
  player.update({ ...snapshot, readyRanges: [{ start: 0, end: 10 }] }, { timeSec: 1.5, paused: false });
  await delay(2, signal());
  assert.ok(calls.some(call => call[0] === "play" && call[2] === 0.5));
  const changed = { ...clip, voice: "v2" };
  player.update({ ...snapshot, timeline: scheduleDub([changed]), readyRanges: [{ start: 0, end: 10 }] }, { timeSec: 1.6, paused: false });
  await delay(2, signal());
  assert.equal(calls.filter(call => call[0] === "play").at(-1)[4], "v2");
  player.update({ ...snapshot, readyRanges: [{ start: 0, end: 10 }] }, { timeSec: 1.7, paused: false });
  await delay(2, signal());
  assert.equal(calls.filter(call => call[0] === "play").at(-1)[4], "v");
  player.dispose();
  assert.ok(calls.some(call => call[0] === "gain" && call[1] === 1));
  const queue = new LiveDubbingQueue(port);
  queue.enqueue([clip, { ...clip, id: "second" }]);
  await delay(70, signal());
  assert.ok(calls.some(call => call[0] === "play" && call[1] === "second"));
  queue.clear();
});

test("file-backed cache and WAV adapter survive reopening", async () => {
  const path = await mkdtemp(join(tmpdir(), "transvideo-test-"));
  try {
    const wave = join(path, "sample.wav");
    await writeFile(wave, encodeWav(pcm(3)));
    const registry = new SourceRegistry();
    registry.register(new WavFileAdapter());
    const { source } = await registry.resolve({ media: { id: "file", uri: wave } }, signal());
    assert.equal(duration(await source.read(1, 2, signal())), 1);
    const cache = new VideoTextCache(new FileCacheStorage(join(path, "cache")));
    const window = { range: { start: 0, end: 3 }, cues: [{ ...cue("x", 0, 1), translated: "Chào", provider: "test", quality: "translated" }] };
    await cache.putWindow("video", window);
    const reopened = new VideoTextCache(new FileCacheStorage(join(path, "cache")));
    assert.deepEqual((await reopened.get("video")).windows, [window]);
    await reopened.clear();
    assert.equal(await reopened.get("video"), undefined);
  } finally { await rm(path, { recursive: true, force: true }); }
});

test("HTTP adapters handle real request serialization and responses against a local service", async () => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    const body = Buffer.concat(buffers);
    requests.push({ path: req.url, headers: req.headers, body });
    if (req.url === "/audio/transcriptions") {
      const text = body.toString();
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(text.includes("verbose_json") ? { language: "en", segments: [{ start: 0, end: 1, text: "Hi" }] } : { text: "Hi", languages: [{ code: "en" }] }));
    } else if (req.url === "/chat/completions") {
      const data = JSON.parse(body);
      const input = JSON.parse(data.messages.at(-1).content);
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ translations: input.cues.map(c => ({ id: c.id, text: "Chào" })) }) } }] }));
    } else if (req.url === "/translate") {
      res.end(JSON.stringify({ translatedText: JSON.parse(body).q.map(() => "Xin chào") }));
    } else if (req.url === "/audio/speech" || req.url === "/cognitiveservices/v1") {
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(asset(1).bytes);
    } else { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: "test-key", model: "test" };
    const audio = { bytes: encodeWav(pcm(1)), mimeType: "audio/wav", extension: "wav" };
    const asr = new OpenAiAsrProvider(config);
    assert.equal((await asr.transcribe(audio, { language: "en", durationSec: 1 }, signal())).segments[0].text, "Hi");
    const chunkAsr = new OpenAiAsrProvider({ ...config, timestamps: "chunk" });
    assert.equal((await chunkAsr.transcribe(audio, { language: "auto", durationSec: 1 }, signal())).segments[0].end, 1);
    const request = { cues: [cue("a", 0, 1)], sourceLanguage: "en", targetLanguage: "vi", style: "general", context: [] };
    assert.equal((await new OpenAiTranslationProvider(config).translate({ ...request, style: "Báo chí",
      systemPrompt: "Giữ nguyên tên sản phẩm.", coherentDialogue: true,
      sourceContext: { before: [], after: [cue("next", 1, 2, "Next line")], title: "Report" } }, signal())).translations[0].text, "Chào");
    const chat = JSON.parse(requests.find(r => r.path === "/chat/completions").body);
    assert.equal(chat.messages[0].role, "system");
    assert.match(chat.messages[0].content, /văn phong báo chí/);
    assert.match(chat.messages[0].content, /Giữ nguyên tên sản phẩm/);
    assert.match(chat.messages[0].content, /continuous dialogue/);
    const chatInput = JSON.parse(chat.messages[1].content);
    assert.equal(chatInput.sourceContext.after[0].text, "Next line");
    assert.equal(chatInput.cues[0].durationSec, 1);
    assert.equal((await new LibreTranslateProvider(config).translate(request, signal())).translations[0].text, "Xin chào");
    const options = { language: "vi", voice: { id: "test" }, rate: 1 };
    assert.equal((await new OpenAiTtsProvider(config).synthesize("Hi", options, signal())).durationSec, 1);
    assert.equal((await new AzureTtsProvider({ ...config, voice: "vi-VN-HoaiMyNeural" }).synthesize("<hello>", options, signal())).durationSec, 1);
    assert.match(requests[0].headers["content-type"], /multipart\/form-data/);
    assert.equal(requests[0].headers.authorization, "Bearer test-key");
    assert.ok(!requests[1].body.toString().includes("timestamp_granularities"));
    assert.match(requests.at(-1).body.toString(), /&lt;hello&gt;/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("9router discovers separate modalities, submits gateway voice IDs, and handles MP3 output", async () => {
  const requests = [];
  // Two MPEG-1 Layer III frames at 128 kbps, 44.1 kHz (417 bytes each).
  const mp3 = Buffer.alloc(834);
  for (const offset of [0, 417]) mp3.set([0xff, 0xfb, 0x90, 0x64], offset);
  assert.ok(Math.abs(mp3Duration(mp3) - 2 * 1152 / 44100) < 0.0001);
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    requests.push({ path: req.url, body, auth: req.headers.authorization });
    if (req.url === "/v1/models/stt") res.end(JSON.stringify({ data: [{ id: "cx/transcribe" }] }));
    else if (req.url === "/v1/models") res.end(JSON.stringify({ data: [{ id: "Daily", owned_by: "combo" }] }));
    else if (req.url === "/v1/models/tts") res.end(JSON.stringify({ data: [{ id: "provider/voice" },
      { id: "openrouter/elevenlabs/eleven-v4-turbo" }] }));
    else if (req.url === "/v1/audio/transcriptions") res.end(JSON.stringify({ text: "hello" }));
    else if (req.url === "/v1/audio/speech") {
      res.writeHead(200, { "Content-Type": "audio/mp3" });
      res.end(mp3);
    } else { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const selected = await new NineRouterClient({ baseUrl, apiKey: "test-gateway" }).createProviders({
      stt: true, llm: true, tts: true
    }, signal());
    assert.deepEqual(selected.models, { stt: "cx/transcribe", llm: "Daily", tts: "provider/voice" });
    assert.equal(selected.asr.maxAudioSec, 8);
    const result = await selected.asr.transcribe({ bytes: encodeWav(pcm(1)), mimeType: "audio/wav", extension: "wav" },
      { language: "en", durationSec: 1 }, signal());
    assert.equal(result.segments[0].text, "hello");
    const voice = await selected.tts.synthesize("hello", { voice: DEFAULT_OPTIONS.voice, language: "vi", rate: 1 }, signal());
    assert.equal(voice.mimeType, "audio/mpeg");
    const ttsRequest = requests.find(r => r.path === "/v1/audio/speech");
    assert.equal(JSON.parse(ttsRequest.body).model, "provider/voice");
    assert.equal(ttsRequest.auth, "Bearer test-gateway");
    const sttRequest = requests.find(r => r.path === "/v1/audio/transcriptions");
    assert.ok(!sttRequest.body.includes("timestamp_granularities"));
    const router = new NineRouterClient({ baseUrl, apiKey: "test-gateway",
      ttsModel: "openrouter/elevenlabs/eleven-v4-turbo/brian" });
    const catalog = await router.listVoices({ provider: "openrouter", language: "vi" }, signal());
    assert.ok(catalog.some(option => option.id.endsWith("/sarah") && option.source === "documented"));
    assert.ok(catalog.some(option => option.id.endsWith("/brian") && option.source === "configured"));
    const selectable = new NineRouterTtsProvider({ baseUrl, apiKey: "test-gateway", model: "openrouter/elevenlabs/eleven-v4-turbo/brian" });
    await selectable.synthesize("hello", { voice: { id: "sarah" }, language: "vi", rate: 1 }, signal());
    assert.equal(JSON.parse(requests.at(-1).body).model, "openrouter/elevenlabs/eleven-v4-turbo/sarah");
    assert.equal(selectable.resolveVoice({ id: "edge-tts/vi-VN-HoaiMyNeural" }), "edge-tts/vi-VN-HoaiMyNeural");
    assert.equal(selectable.resolveVoice({ id: "default", providerVoices: { "9router": "provider/custom" } }), "provider/custom");
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("FFmpeg source reads media ranges, live frames and encodes Opus", {
  skip: !process.env.FFMPEG_PATH || !process.env.FFPROBE_PATH
}, async () => {
  const path = await mkdtemp(join(tmpdir(), "transvideo-ffmpeg-"));
  try {
    const wave = join(path, "sample.wav");
    await writeFile(wave, encodeWav(pcm(9)));
    const adapter = new FfmpegMediaAdapter({ ffmpeg: process.env.FFMPEG_PATH, ffprobe: process.env.FFPROBE_PATH, realtime: false });
    const source = await adapter.open({ media: { id: "ffmpeg", uri: wave } }, signal());
    assert.equal(source.kind, "vod-audio");
    assert.equal(duration(await source.read(3, 5, signal())), 2);
    const encoded = await new FfmpegOpusEncoder(process.env.FFMPEG_PATH).encode(pcm(9), signal());
    assert.equal(encoded.mimeType, "audio/ogg");
    const live = await adapter.open({ media: { id: "ffmpeg", uri: wave }, live: true }, signal());
    let seconds = 0;
    for await (const frame of live.frames(signal())) seconds += duration(frame);
    assert.ok(Math.abs(seconds - 9) < 0.001);
  } finally { await rm(path, { recursive: true, force: true }); }
});

test("FFmpeg demuxes remote MP4 byte ranges and HLS playlists", {
  skip: !process.env.FFMPEG_PATH || !process.env.FFPROBE_PATH
}, async () => {
  const path = await mkdtemp(join(tmpdir(), "transvideo-http-media-"));
  let server;
  try {
    execFileSync(process.env.FFMPEG_PATH, ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=500:duration=4",
      "-c:a", "aac", "-movflags", "+faststart", join(path, "audio.m4a")], { windowsHide: true });
    execFileSync(process.env.FFMPEG_PATH, ["-y", "-v", "error", "-i", join(path, "audio.m4a"),
      "-c:a", "copy", "-f", "hls", "-hls_time", "1", "-hls_list_size", "0", join(path, "media.m3u8")], { windowsHide: true });
    const rangeRequests = [];
    server = createServer(async (req, res) => {
      try {
        const filename = new URL(req.url, "http://127.0.0.1").pathname.slice(1);
        if (!/^(?:audio\.m4a|media\.m3u8|media\d+\.ts)$/.test(filename)) { res.writeHead(404); res.end(); return; }
        const bytes = await readFile(join(path, filename));
        const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
        const common = { "Accept-Ranges": "bytes", "Content-Type": filename.endsWith(".m3u8") ? "application/vnd.apple.mpegurl"
          : filename.endsWith(".ts") ? "video/mp2t" : "audio/mp4" };
        if (range) {
          rangeRequests.push(filename);
          const start = Number(range[1]), end = Math.min(bytes.length - 1, range[2] ? Number(range[2]) : bytes.length - 1);
          if (start > end) { res.writeHead(416); res.end(); return; }
          res.writeHead(206, { ...common, "Content-Range": `bytes ${start}-${end}/${bytes.length}`, "Content-Length": end - start + 1 });
          res.end(bytes.subarray(start, end + 1));
        } else { res.writeHead(200, { ...common, "Content-Length": bytes.length }); res.end(bytes); }
      } catch { res.writeHead(500); res.end(); }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const adapter = new FfmpegMediaAdapter({ ffmpeg: process.env.FFMPEG_PATH, ffprobe: process.env.FFPROBE_PATH });
    const mp4 = await adapter.open({ media: { id: "mp4", uri: base + "/audio.m4a" } }, signal());
    assert.equal(mp4.kind, "vod-audio");
    assert.equal(duration(await mp4.read(1, 3, signal())), 2);
    assert.ok(rangeRequests.includes("audio.m4a"));
    const hls = await adapter.open({ media: { id: "hls", uri: base + "/media.m3u8" } }, signal());
    assert.equal(hls.kind, "vod-audio");
    assert.ok(duration(await hls.read(0, 1, signal())) >= 0.99);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(path, { recursive: true, force: true });
  }
});
