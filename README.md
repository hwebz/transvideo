# TransVideo Core

Portable TypeScript engine for subtitle translation, speech recognition, and video dubbing. This repository contains an independent implementation of the core processing algorithms and integration interfaces. See the [architecture research](Kien-truc-extension-tham-chieu.md) for background.

The root package exports a runtime-neutral core from `transvideo-core` and Node-specific adapters from `transvideo-core/node`. The latter can be used by Electron's main process, a desktop background service, or a web backend. The core uses typed arrays, standard promises, HTTP transport interfaces and AbortController. It does not import Node, Electron, React or React Native APIs. A separate TypeScript check compiles the core with Node types disabled.

## Run immediately

Requires Node 22 or later and npm.

```sh
npm install
npm run build
npm run cli -- --demo --out output/demo
```

The demo exercises PCM input, silence compaction, ASR, translation, synthesis, timeline alignment, and file export with deterministic simulated providers. It writes `subtitles.vtt`, `cues.json`, `dubbing.json` and WAV clips. The simulated audio represents test tones.

```sh
npm run typecheck
npm test
```

The default tests use simulated providers and a real local HTTP test server. Set `FFMPEG_PATH` and `FFPROBE_PATH` to executable paths to enable real container, streaming, Range, and compressed-audio integration tests as well. FFmpeg and FFprobe are optional external programs for the Node media adapter. Direct WAV input and supplied captions work independently of them.

## Chrome / Brave extension demo

Build the Manifest V3 extension using the portable VOD and live pipelines in the core.

```sh
npm install
npm run build:extension
```

1. Open `chrome://extensions` or `brave://extensions`, enable Developer mode and select **Load unpacked**.
2. Select the project's `dist/extension` directory and pin **TransVideo Core Live** to the toolbar.
3. Open a video, for example [the benchmark YouTube video](https://www.youtube.com/watch?v=xVgPD4R5teI). Open the extension's toolbar popup, expand **9router & advanced settings**, and enter your 9router API key. The local endpoint and example model IDs are prefilled for the configured 9router setup. The key is retained in extension session storage until the browser session ends.
4. Choose **Auto · synchronized prefetch**, source and target languages, a translation style, and optionally enable **Dubbing**. The **Voices** button retrieves the voice catalog from 9router. Enter a short or provider-qualified voice ID to select a voice.
5. Click **Start translation** and play the video. Auto mode pauses finite videos while detecting a full caption track or a readable audio source. The video resumes once its opening translated subtitle and voice buffer is ready. The overlay uses the video clock to select cues and the core playback synchronizer schedules decoded speech. Stop from the overlay or popup.

### Video summaries

Expand **Video summary** in the popup. Choose **Whole video (auto)** to fetch the full caption track or transcribe readable VOD audio, or **Processed transcript only** to summarize the speech already collected by translation. Enter a custom summary prompt (for example, `Tóm tắt theo phong cách báo chí, nêu 5 ý chính và kết luận`) and optionally choose a separate 9router LLM model. The output language follows **Translate to**.

Click **Summarize video**. This job runs independently of the translation and dubbing session and continues when the popup closes. If the player exposes only live audio, start translation to collect speech first. The result shows whether the transcript is full or partial, its source, coverage, LLM requests and available token usage. Copy the summary or download it as Markdown. Results and captured text are kept in browser session storage.

On YouTube watch pages, a **Video summary** panel appears directly below the player. It starts collapsed and displays the status of the current video's summary. Expand it to read the live Markdown preview, start or cancel a summary, regenerate it, or use **Copy** to copy the raw Markdown text. The page and popup share the same session state, and the panel resets when YouTube navigates to a different video.

For public YouTube videos, **Fast · free transcript APIs + local fallback** resolves the video ID directly. The core's `fetchYouTubeTranscript` first tries [FreeTranscriptAPI](https://freetranscriptapi.com/docs), then [TranscribeYouTube](https://transcribeyoutube.com/api-docs). These keyless services have per-IP usage limits. Only the public video ID or its canonical URL and requested language are sent; the 9router key stays with the local gateway. If the services fail, the extension falls back to player discovery, the media bridge and available audio. Choose **Local player / bridge only** to use local source resolution. A completed full transcript is cached in session storage and can be reused across repeated summaries of the same YouTube video.

The portable `VideoSummarizer` accepts either a `VodSource` or a timed transcript. It reuses known STT ranges, recognizes missing audio intervals, and joins the complete source speech with minute-level timestamp anchors. Transcripts within the character budget use one LLM request. Longer transcripts are summarized in bounded sections and consolidated into one result. The final LLM response streams into the popup, which displays the first text and total latency when available. Stream activity renews the request timeout, and an interruption after output begins keeps the draft available for reading and copying. Automatic retries occur only before visible output. A 9router connection can supply both `summary` and `asr` providers through `NineRouterClient.createProviders`.

```ts
const { summary, asr } = await router.createProviders({ llm: true, stt: source.kind === "vod-audio", tts: false }, signal);
const summarizer = new VideoSummarizer(summary!, asr ? new AsrCoordinator([asr]) : undefined);
const result = await summarizer.summarize({ source }, {
  language: "vi", prompt: "Tóm tắt theo phong cách báo chí, nêu các ý chính."
}, signal, progress => console.log(progress));
```

### Local media bridge

Some YouTube players expose a caption URL with an empty response and provide media through segmented streams. The local bridge resolves public YouTube caption tracks and audio URLs, and serves PCM intervals through FFmpeg when captions are unavailable. It uses yt-dlp and FFmpeg on the machine. To run the bridge, install yt-dlp (for example, `python -m pip install yt-dlp`) and provide FFmpeg on PATH or through `FFMPEG_PATH`. Then run:

~~~sh
npm run media:bridge
~~~

On Windows, the background launcher starts the local Node bridge without opening a console window:

~~~sh
npm run media:bridge:background
~~~

The bridge listens on loopback port 20129. Keep it running alongside your 9router service. The background launcher exits after confirming the bridge is ready; it also reports if an instance is already running. To stop a background instance, use the PID it prints with `Stop-Process -Id <PID>` in PowerShell. The bridge does not require your 9router API key. The extension first attempts caption discovery in the page and can decode ordinary finite audio/video files directly in the browser. When a public YouTube track needs the bridge, it fetches captions before selecting STT. The **Audio prefetch** option explicitly selects audio recognition, and **Caption prefetch** requires a full caption source for VOD. **Live tab audio** is the immediate capture route for streams without future media.

On Windows, the installed 9router transcription route can also launch FFmpeg while converting STT input. Run `npm run patch:9router:ffmpeg` to add `windowsHide` to that route; the script saves the original compiled route beside it as `.transvideo-original`. Restart 9router after applying the patch. Re-run the command after upgrading 9router if its packaged route is replaced.

The synchronized demo uses a nominal ten-second caption opening window or an eight-second audio opening window, 14-second rolling windows, and a 45-second lookahead. Caption boundaries are adjusted to keep a coherent spoken unit together. The startup/resume target is eight seconds for caption tracks or six seconds for audio. The audio branch uses short STT anchors with bounded concurrency and recognizes the next window while translating the current window. The video is held again if its contiguous ready buffer approaches exhaustion. Errors in required translation or voice data keep the buffer from being marked complete; missing TTS blocks are retried. Startup time depends on source discovery, provider latency and whether voice is enabled. Browser playback timing is based on source caption or approximate STT timestamps.

### Multi-site synchronized playback (extension v0.4.0)

The extension locates visible HTML5 players in the selected tab and permitted iframe documents. It binds the playback clock, subtitle overlay, buffering and original audio volume to the selected frame, including JW Player and MediaSource-based players.

Auto mode first looks for usable full caption tracks. Audio prefetch discovers media URLs from player metadata, browser resource timing and manifest response metadata. Clear HLS VOD playlists use the portable `parseHlsPlaylist` and `createSegmentedVodSource` APIs. Static single-period DASH with audio SegmentTemplate timelines is supported as well. The browser fetches the media segments needed for the current prefetch window and passes their bytes to the local bridge, which demuxes audio with FFmpeg. Progressive MP4/WebM sources that support HTTP byte ranges can be read through an expiring, destination-pinned local relay. Small direct files can still use browser decoding.

The existing contextual translation, voice selection, 45-second rolling lookahead, seek cancellation and synchronized playback gate apply to these sources. The popup now displays the detected player, source protocol and whether the player is embedded. If the video source or frame changes, the old translation session stops and can be restarted on the new source. For an additional site or CDN, click **Allow additional media sites** in the popup and grant the optional browser host permission. This grants access to HTTP and HTTPS origins. Motphim, AnimeVietsub, YouTube and the observed Motphim media CDN have built-in host permissions.

Reload the unpacked extension from `dist/extension` after building with `npm run build:extension`, and keep the updated media bridge and 9router running. The v0.3.0 frozen release remains in `releases/TransVideo-Core-Live-v0.3.0.zip`.

The adapter handles accessible, finite, clear media. Encrypted HLS, protected DASH, DASH multi-period/SegmentBase, and inaccessible iframe/CDN sources need additional authorized source support. Use a full caption track if available or choose live capture explicitly for these inputs. The live mode inherits capture latency. See the [v0.4.0 evaluation](output/custom-player-v04/evaluation.md) for measured browser results.

### Lower token use and fewer playback stalls

The default **Compact** translation context reduces repeated dialogue sent to the LLM. Choose **Balanced** when you want a wider history. Audio prefetch uses STT slices up to eight seconds, longer VOD windows and a shorter buffer refill target. The service worker reports LLM input and output token totals whenever the OpenAI-compatible endpoint includes usage fields. See the [token and smoothness report](output/custom-player-v04/optimization.md).

### Context-aware dialogue and narration

Version 0.3 enables the portable core's `EngineOptions.coherentDialogue` option in the extension and in the media CLI. It groups fragments belonging to one continuous thought before translation, including artificial boundaries from text-only ASR, while retaining the original start/end timestamps. For full caption tracks, grouping occurs before the VOD windows are planned so a complete utterance can extend across an old window boundary. Distinct speakers and meaningful pauses normally remain separate.

Each LLM request receives the ordered current cues, up to 14 preceding bilingual cues, a bounded read-only source context (up to eight preceding and six following cues when available), the media title and a compact story/terminology profile. The system prompt explicitly guides consistent forms of address, terminology, references, idioms, and sentence continuations. Context and nearby batch contents participate in the cache key. For audio VOD, the next ASR window is recognized ahead of time and may supply following context; true live input uses preceding dialogue as it becomes available.

Complete utterances are synthesized together. Closely connected translated fragments can share a TTS block, and long subtitle text is paginated against the existing media timeline while the voice clip continues playing. Context-aware grouping and the additional LLM context can increase opening-buffer time, while the playback gate preserves timestamp synchronization.

The extension targets Chrome/Chromium 116 and later. It connects directly to a running local 9router service at `http://localhost:20128/v1` by default. Browser session storage holds the API key, so the `.env` file is used only by the benchmark script. The popup's metrics export includes text cues, timing events, ready buffer coverage, startup timing and voice scheduling offsets.

```mermaid
flowchart LR
  P[Toolbar popup] --> B[MV3 service worker]
  B -->|Tab stream ID| O[Offscreen document]
  V[Video tab] -->|Tab audio| O
  O --> W[16 kHz PCM AudioWorklet]
  W --> E[Core LiveSession]
  V -->|Visible CC| C[Content script]
  C --> B --> E
  E <-->|STT / LLM / TTS| R[Local 9router]
  E -->|Text and timing| B
  B --> C
  B --> P
  E --> Q[Core LiveDubbingQueue]
  Q --> O
  O -->|Original audio + translated speech| A[Audio device]
```

The diagram shows the live fallback path. In synchronized VOD mode, a MAIN-world discovery function reads complete caption tracks and media candidates. The offscreen document opens a VodSession with a caption or PCM interval source. Its window scheduler fills a rolling buffer in the background, decodes the voice clips and runs PlaybackSynchronizer against the player clock supplied by the content script. The content script owns the buffering pause/resume and renders the cue at the current video timestamp or active speaking cue. In live audio mode, the chunk-to-subtitle metric begins when the VAD releases an audio chunk, and the listening interval and speech playback queue add to the viewer's perceived delay. See [Chrome tabCapture](https://developer.chrome.com/docs/extensions/reference/api/tabCapture) and [offscreen documents](https://developer.chrome.com/docs/extensions/reference/api/offscreen).

### Browser evaluation

The browser test opens a separate Brave/Chrome profile, loads the unpacked build, imports the local `.env` settings, captures browser-tab audio while video plays at normal speed, and saves an overlay screenshot, popup screenshot and JSON measurements. The browser path can be set with `BROWSER_PATH`. This command tests the provided real YouTube video directly.

```powershell
npm run test:extension -- --youtube 'https://www.youtube.com/watch?v=xVgPD4R5teI' --mode auto --seconds 25 --tts --voice sarah --style host --out output/extension-demo/vod-youtube
```

For a downloaded video excerpt, or real dubbing with an explicit voice, use the following command.

```powershell
npm run test:extension -- --video output/extension-demo/real-video.mp4 --mode audio --seconds 35 --tts --voice brian --out output/extension-demo/vod-local-audio
```

Use `--style professional`, `--system-prompt "Your guidance"`, or `--mode captions` with `--youtube` to evaluate other settings. For a local video with an existing WebVTT track, pass `--mode captions --captions-file path/to/transcript.vtt`. Use `--mode live` to reproduce the original tab-audio latency benchmark. The harness uses the documented allowlisted extension ID switch for automated capture in its isolated test profile. Normal installations start capture through the toolbar action.

The original live browser measurements, screenshots and observations from the supplied video are in [the extension evaluation report](output/extension-demo/evaluation.md). Synchronized VOD research is in [the prefetch and synchronization report](Nghien-cuu-prefetch-va-dong-bo.md). Actual playback, buffering, voice timing, and seek measurements for version 0.2.0 are in [the synchronized browser evaluation](output/extension-demo/synchronized-evaluation.md). For version 0.3.0, [the context-aware dialogue evaluation](output/extension-demo/contextual-dialogue-report.md) compares real before/after translations and playback measurements.

## Core architecture

```mermaid
flowchart TB
  subgraph Platforms
    E[Electron desktop]
    R[React Native mobile]
    B[Browser extension]
    W[Web frontend]
    N[Node CLI / backend]
  end
  Platforms --> P[Platform adapters]
  P --> S[SourceRegistry]
  S --> C[Caption / live DOM text]
  S --> V[VOD PCM / FFmpeg media]
  S --> L[Live PCM frames]
  C --> T[Caption normalization]
  V --> A[Window planning / silence compaction / encoder]
  L --> D[Streaming VAD]
  A --> ASR[ASR coordinator]
  D --> ASR
  ASR --> T
  T --> TR[Translation coordinator / context / fallback]
  TR --> CACHE[Persistent text cache]
  TR --> UI[Subtitle events]
  TR --> TTS[Priority synthesis / voice fallback]
  TTS --> SYNC[Timeline scheduler / live queue]
  SYNC --> P
  ASR <--> API[Configured API providers]
  TR <--> API
  TTS <--> API
```

| Module | Responsibility |
|---|---|
| `src/core/types.ts` | Source, provider, event, PCM, audio clip and configuration interfaces |
| `src/core/sources.ts` | Priority-ordered source discovery, supplied captions and PCM, custom platform sources, lazy failover to matching alternative media URLs |
| `src/core/captions.ts` | SRT, WebVTT, YouTube JSON3/XML, Bilibili JSON, cue normalization, overlap merging, live caption assembly, display layout, WebVTT export |
| `src/core/audio.ts` | WAV demux/mux, downmix, resampling, energy-based silence compaction with original timestamp mapping, speech-band live VAD |
| `src/core/coordinators.ts` | ASR recovery by smaller slices, provider cooldown/failover, translation batches, rolling context and story profiles, LRU caches, pronunciation, TTS block planning and bounded priority concurrency |
| `src/core/providers.ts` | Configurable OpenAI-compatible transcription, chat translation and synthesis APIs, LibreTranslate, injected browser on-device Translator API, Azure Speech TTS |
| `src/core/styles.ts` | Vietnamese translation-style catalog, aliases, system prompt composition, and style isolation |
| `src/core/engine.ts` | VOD and live sessions, progress events, rolling prefetch, seek/pause/resume, generation cancellation, ordered live ASR, stale-result rejection |
| `src/core/timeline.ts` | VOD windows, contiguous ready ranges, dub alignment and rate adjustment, playback synchronization, live playback queue |
| `src/core/cache.ts` | Portable storage contract, serialized text-only cache writes, expiry, byte/entry limits, partial coverage |
| `src/node/media.ts` | WAV file input, FFmpeg container and HLS demuxing, HTTP Range, live PCM frames, optional Ogg Opus encoding |
| `src/node/storage.ts` | File-based cache with hashed identifiers and atomic replacement |
| `src/node/cli.ts` | Working headless consumer of the core, provider configuration, batch/live export |

## Processing flows

### Video on demand

The source registry prioritizes caption tracks. The audio route resolves a finite-duration PCM source, requesting only the required interval from the adapter. Each window is processed as follows.

1. Use cached translated cues if that interval was successfully scanned previously.
2. Otherwise read caption cues, or read PCM, downsample to 16 kHz mono, compact silence and encode audio.
3. Call ASR through the selected providers. Recover source-relative timestamps from the compaction map. If a retryable request fails, split the slice and recover successful parts.
4. Normalize and deduplicate cues at window boundaries. Translate in batches with provider fallback, a rolling six-cue context and optional story profile (characters, terms, plot).
5. Publish translated cues, save successful text to the portable cache, and synthesize optional voice blocks. Grouped contextual TTS uses adjacent cues and keeps their IDs.
6. Commit ready ranges and schedule audio in chronological order.

Fast mode uses 26-second logical windows with 1.5-second audio overlap and a 60-second lookahead. Contextual mode processes a video of up to 180 seconds in one window, or uses a 50-second opening window followed by 100-second rolling windows with a 75-second lookahead. Text-only transcription providers use additional short, energy-aware sub-slices to generate approximate cue timestamps.

A playback frontend calls `advanceTo(currentTime)` periodically, `seek(currentTime)` on user seeks, and `pause()` / `resume()` as its lifecycle requires. Calls are coalesced into a single active VOD processing task. ASR and translation for the following window overlap previous voice synthesis, with at most two outstanding synthesis windows and audio committed in order. Seeking cancels the obsolete horizon, and windows are committed only after signal checks. `processAll()` processes the entire source for export and retains all audio assets. Behind-playback audio is pruned in rolling mode and can be regenerated from cached text.

### Live video

```mermaid
sequenceDiagram
  participant P as Platform capture
  participant V as Live VAD
  participant E as LiveSession
  participant A as ASR
  participant T as Translation/TTS
  participant O as Platform outputs
  P->>V: Timestamped PCM frames
  V->>E: Speech-bounded chunks
  E->>A: Parallel ASR (max 2)
  A-->>E: Transcripts, ordered commit
  E->>T: Contextual text and voice
  T-->>E: Translation and audio
  E-->>O: Cue and live audio events
  O->>O: Arrival-ordered playback and ducking
```

Live captions may enter directly through an async iterable of finalized cues, avoiding ASR. `LiveCaptionAssembler` turns interim text snapshots into finalized cues. Live audio uses an adaptive noise floor, speech-band energy, pre-roll, silence boundaries and forced split overlap. The session starts ASR work up to two requests in parallel while consuming results in arrival order. It caps pending chunks at four and drops stale outputs over 15 seconds; live cues have no VOD cache writes. `LiveDubbingQueue` handles arrival-ordered audio playback with queue length and age limits.

## Real providers

The core accepts custom implementations of `AsrProvider`, `TranslationProvider`, `TtsProvider`, and `AudioEncoder`. The CLI exposes the following environment variables. Supply your own service credentials or configure local services. Credentials are passed to the provider instance and are absent from caption cache files.

| Purpose | Environment variables |
|---|---|
| Timestamped ASR, e.g. an OpenAI-compatible Whisper server | `ASR_BASE_URL`, `ASR_MODEL`, `ASR_API_KEY`, optional `ASR_TIMESTAMPS=segments` |
| Newer text-only ASR | Set `ASR_TIMESTAMPS=chunk` for an API returning transcript text, including `gpt-transcribe`. Core anchors output to short submitted audio regions. |
| LLM translation | `TRANSLATION_BASE_URL`, `TRANSLATION_MODEL`, `TRANSLATION_API_KEY` (OpenAI-compatible chat completions) |
| LibreTranslate | `LIBRETRANSLATE_URL`, optional `LIBRETRANSLATE_API_KEY` |
| Azure neural TTS | `AZURE_TTS_URL` (e.g. your regional speech endpoint ending in `.tts.speech.microsoft.com`), `AZURE_TTS_KEY`, `AZURE_TTS_VOICE` |
| OpenAI-compatible TTS | `TTS_BASE_URL`, `TTS_MODEL`, `TTS_API_KEY` |
| Media tooling | `FFMPEG_PATH`, `FFPROBE_PATH`, `USE_OPUS=1` to opt into compressed ASR upload |
| Cache | `TRANSVIDEO_CACHE_DIR` (default `.transvideo-cache`) |

### 9router gateway

9router is an optional provider bundle for STT, chat translation and voice synthesis. Copy [.env.example](.env.example) to `.env` (the local file is ignored by Git), then configure the gateway URL and key. The CLI and benchmark load this file automatically.

| Setting | Example |
|---|---|
| `NINE_ROUTER_BASE_URL` | `http://localhost:20128/v1` |
| `NINE_ROUTER_API_KEY` | Your gateway key |
| `NINE_ROUTER_STT_MODEL` | `cx/transcribe` |
| `NINE_ROUTER_LLM_MODEL` | `Daily` |
| `NINE_ROUTER_TTS_MODEL` | A provider-qualified model or voice ID from 9router |
| `NINE_ROUTER_STT_TIMESTAMPS` | `auto`, `segments`, or `chunk` |

Leave model IDs blank to discover the configured modality catalogs. The gateway's `cx/transcribe` and `codex/transcribe` models use short chunk-based timestamps because their responses contain text only. 9router's TTS adapter sends its provider-qualified voice ID in the model field and determines duration from MP3 frames or WAV samples. [9router STT API](https://github.com/decolua/9router/blob/master/skills/9router-stt/SKILL.md), [9router TTS API](https://github.com/decolua/9router/blob/master/skills/9router-tts/SKILL.md).

```powershell
npm run cli -- --provider 9router --input movie.mp4 --source en --target vi
npm run benchmark:9router -- --input movie.mp4 --seconds 35 --chunk-seconds 4 --source en --target vi --tts-smoke --out output/9router-benchmark/live
```

The benchmark feeds FFmpeg audio at playback speed, emits finalized STT text, submits it through the normal live translation pipeline, and records individual provider round trips, time from VAD chunk release to output, and latency from the final source PCM frame in each chunk to output. It exports a Markdown report, JSON timing observations, and VTT files. `--tts-smoke` tests one translated utterance separately after the latency run. `--tts` measures the live synthesis pipeline as well. The router's Codex STT implementation also requires an FFmpeg executable available to the **9router server process**. [9router Codex STT implementation](https://github.com/decolua/9router/issues/5074).

### Select and preview voices

The 9router voice catalog combines configured models, gateway-provided voice metadata where available, and documented ElevenLabs voice IDs. A catalog option includes the actual provider-qualified ID, display label, model and source. This lets a future app present the same choices and distinguish discovered models from published voice choices. The configured voice remains the default; an explicit selection overrides it.

```powershell
npm run cli -- --provider 9router --list-voices
npm run cli -- --provider 9router --list-voices --voice-provider openrouter
npm run cli -- --provider 9router --preview-voice --voice sarah --target vi --out output/sarah
npm run cli -- --provider 9router --input movie.mp4 --target vi --voice brian
```

With the configured OpenRouter Eleven v4 Turbo model, short names such as `brian`, `sarah`, `george`, `adam`, `alice`, and `jessica` resolve to the corresponding model-qualified 9router voice. A complete ID such as `openrouter/elevenlabs/eleven-v4-turbo/sarah` can also select a specific model and voice. Other models and custom provider voices can use their full gateway IDs. The Eleven v4 Turbo names are published in OpenRouter's speech model catalog. [OpenRouter ElevenLabs voices](https://openrouter.ai/elevenlabs/eleven-v4-turbo), [speech model discovery](https://openrouter.ai/docs/guides/overview/multimodal/tts).

Programmatic voice selection:

```ts
const router = new NineRouterClient({ baseUrl, apiKey, ttsModel: "openrouter/elevenlabs/eleven-v4-turbo/brian" });
const choices = await router.listVoices({ language: "vi" });

// Set voice at session creation using an ID selected from the catalog.
const session = await engine.open(request, { voice: { id: choices[0]?.id ?? "default" }, targetLanguage: "vi" });

// Switch voice without re-translating existing cues.
await session.setVoice({ id: "sarah" });
```

For VOD, `setVoice()` cancels obsolete synthesis and regenerates audio in the current playback horizon from the existing translated text. For live sessions, subsequent utterances use the selected voice and results synthesized for the previous voice are discarded. Frontends receive a `voice-changed` event and can update their player or live audio queue immediately. A voice can also provide per-provider IDs through `Voice.providerVoices` for a fallback chain.

### Translation styles and custom system prompts

Choose a preset by its stable ID or Vietnamese label. The style guidance is inserted into the **system message** of the LLM request, together with optional custom instructions. The cue protocol preserves the source meanings, timestamps and IDs, and optionally creates a concise spoken version for dubbing.

| Style ID | Vietnamese label | Intended register |
|---|---|---|
| `general` | Tự nhiên | Neutral, natural |
| `professional` | Chuyên nghiệp | Business, formal and precise |
| `journalistic` | Báo chí | Objective news reporting |
| `host` | Dẫn chương trình | Engaging presentation and transitions |
| `streamer` | Streamer | Informal, energetic livestream dialogue |
| `street-humor` | Boy phố hài hước | Playful Vietnamese colloquial expression |
| `speaker` | Diễn giả | Persuasive, measured speech |
| `educational` | Giảng dạy | Clear instructional explanation |
| `storyteller` | Kể chuyện | Consistent narrative tone |
| `documentary` | Phim tài liệu | Accurate, calm narration |
| `review` | Review | Natural evaluation and commentary |
| `cinematic` | Phim và hội thoại | Character-aware dialogue |

```powershell
npm run cli -- --list-styles
npm run cli -- --provider 9router --input movie.mp4 --style journalistic --voice brian
npm run cli -- --provider 9router --input movie.mp4 --style streamer --voice sarah --system-prompt "Xưng hô mình và anh em, giữ thuật ngữ AI bằng tiếng Anh."
npm run cli -- --provider 9router --translate-text "Welcome to the show!" --style "Dẫn chương trình" --subtitles-only
npm run cli -- --provider 9router --input movie.mp4 --style speaker --system-prompt-file my-prompt.txt
```

Library consumers set `EngineOptions.style` and `EngineOptions.systemPrompt` when opening a session. `TRANSLATION_STYLES` and `buildTranslationSystemPrompt()` are exported for UI settings and prompt previews. Optional `TRANSLATION_STYLE` and `TRANSLATION_SYSTEM_PROMPT` values in `.env` establish CLI defaults.

Translation caches are keyed by the effective system prompt, language and provider identity. Changing style or prompt generates a separate translation; changing voice reuses the selected translated text. If an LLM is unavailable and a plain translation provider is used, results are marked `styleApplied: false`, a warning is emitted, and they are excluded from the styled persistent and memory caches. The corresponding true value indicates that the style-capable provider received the request.

The default OpenAI-compatible base is `https://api.openai.com/v1`. When using that default, the CLI also accepts `OPENAI_API_KEY`; any explicitly provided custom base requires its own provider key if authentication is necessary. Local HTTP loopback is accepted for self-hosted providers. For a trusted LAN HTTP deployment, library users can explicitly enable `allowInsecureHttp` in that provider's configuration.

Browser hosts can also inject their native Translator API into `BrowserTranslatorProvider`, with optional language detection. The provider checks language-pair availability, translates locally when available, and participates in the same fallback chain. The browser host handles language-pack download gestures and availability UI. [Chrome Translator API](https://developer.chrome.com/docs/ai/translator-api).

OpenAI's current documentation indicates that its legacy Whisper timestamped transcription and Speech API models have announced retirement dates. The timestamped ASR and Speech adapters are useful for compatible self-hosted server APIs. The `chunk` transcription mode supports the current text-transcription response; Azure Speech is another TTS implementation. Provider model identifiers are configurable. See [OpenAI transcription documentation](https://developers.openai.com/api/docs/guides/speech-to-text), [OpenAI speech documentation](https://developers.openai.com/api/docs/guides/text-to-speech), [Azure Speech REST TTS](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/rest-text-to-speech), and [LibreTranslate API](https://docs.libretranslate.com/api/operations/translate/).

For example, with a locally running LibreTranslate service, in PowerShell:

```powershell
$env:LIBRETRANSLATE_URL = "http://127.0.0.1:5000"
npm run cli -- --captions movie.srt --source en --target vi --subtitles-only --out output/movie
```

For an audio/video source, configure `ASR_MODEL` and the corresponding provider endpoint as above. If using the full voice pipeline, configure at least one TTS provider.

```sh
npm run cli -- --input movie.mp4 --target vi --contextual --out output/movie
npm run cli -- --input "https://your-media-host.example/video.m3u8" --target vi --subtitles-only
npm run cli -- --input "https://your-media-host.example/live.m3u8" --live --target vi
```

On live input, stop with Ctrl+C to flush the CLI output. The output consists of cues, individual audio clips, and a timeline manifest containing their scheduled times and playback rates. A frontend or export renderer can consume the manifest to play or mix audio.

## Integrate from code

The following example uses supplied subtitles so it needs only a translation provider. Supply subtitles as cues or one of the supported caption serialization formats.

```ts
import {
  TranslationEngine, AsrCoordinator, TranslationCoordinator, TtsCoordinator,
  LibreTranslateProvider, VideoTextCache, MemoryCacheStorage
} from "transvideo-core";

const engine = new TranslationEngine({
  asr: new AsrCoordinator([]),
  translation: new TranslationCoordinator([
    new LibreTranslateProvider({ baseUrl: "http://127.0.0.1:5000" })
  ]),
  tts: new TtsCoordinator([]),
  cache: new VideoTextCache(new MemoryCacheStorage())
});

const session = await engine.open({
  media: { id: "stable-video-id", durationSec: 120 },
  captions: [{ id: "line-1", start: 0, end: 2, text: "Hello, welcome." }]
}, { sourceLanguage: "en", targetLanguage: "vi", dubbing: false }, event => {
  if (event.type === "cues") console.log(event.cues);
});

if (session.kind === "vod") {
  const buffer = await session.advanceTo(0);
  // Render buffer.cues and feed buffer.timeline / buffer.readyRanges to playback.
  await session.seek(80);
  session.stop();
}
```

### Platform contracts

| Contract | Implementation provided by a future host |
|---|---|
| `SourceAdapter` | Discover a site's caption tracks, video identity and media candidates, or resolve a local video/file. Built-in registry returns the highest-priority usable source. |
| `VodAudioSource.read(start, end, signal)` | Return mono PCM for that exact source time interval, using platform decoding, HTTP Range, HLS playback or native media APIs. |
| `LiveAudioSource.frames(signal)` | Deliver timestamped PCM frames from tab capture, media element capture, a stream, or microphone with the host's permissions. |
| `LiveCaptionSource.cues(signal)` | Deliver finalized captions from DOM observers or another caption source. |
| `CacheStorage` | IndexedDB, SQLite, filesystem or other persistent host storage. Share one `VideoTextCache` instance between engine sessions in the host. |
| `PlaybackPort` | Native player, AudioContext or other audio output. `setBuffering` owns automatic hold/resume while respecting explicit user pause. `playAudio` must honor cancellation and resolve when playback ends. |
| HTTP provider transport | Inject `fetch` if a runtime uses a custom network bridge or multipart transport. Use a backend proxy for shared provider credentials. |
| AI credentials | Pass credentials into provider constructors from OS secure storage or a trusted backend. Shared keys belong on the backend. |

| Future app | Recommended runtime integration |
|---|---|
| Windows / Linux / macOS | Electron renderer with React or another frontend. Engine in main/worker process, FFmpeg node adapter, filesystem or SQLite, native media playback bridge. |
| Android / iOS | React Native consuming the core or an engine backend. Native decoder/capture and playback bridge, secure storage and SQLite, with platform-supported media capture. |
| Browser extension | Manifest V3 background worker for orchestration and providers, site adapter content scripts for discovery and overlays, offscreen document / Web Audio for media decoding, playback and tab audio capture. |
| Web app | React or another SPA, Web Audio or server-side FFmpeg, IndexedDB cache and backend proxy for protected credentials and cross-origin requests. |
| Backend / CLI | Node adapters already implemented and exercised in the test suite. |

## Architecture coverage and integration status

| Capability from the original architecture | Current core implementation |
|---|---|
| Four input strategies | Caption track, live captions, VOD audio and live audio source contracts, default registry and live caption assembler. Site-specific discovery/capture belongs in platform integrations. |
| Direct MP4, HTTP Range, audio-only extraction, HLS | Working Node FFmpeg adapter with duration checks, candidate fallback, and compressed request encoding. Browser/native decoder adapters can reuse the core contract. |
| VAD, silence compaction, timestamp correction | Implemented in TypeScript; tests exercise signal processing and offset restoration. Energy-based VAD is a lightweight heuristic and can be replaced by a model-based detector later. |
| ASR cloud, retry, split recovery | Configured HTTP provider interface, OpenAI-compatible adapter, smaller-slice recovery. Actual ASR inference requires a real service or local model. |
| Translation engines, context, terminology | OpenAI-compatible LLM, LibreTranslate and an injected browser Translator API, configurable chains, partial fallback, context and profile. |
| TTS, batching and fallback | Azure and OpenAI-compatible synthesis, grouped and single-cue anchor blocks, priority pool, cache, fallback voice preference. Sentence-level timestamps returned by the source are used to anchor clips; provider word alignment is a future optional extension. |
| VOD lookahead, live processing, playback gating | Implemented sessions, cancellation, buffer coverage, seek, schedule, playback and live audio queue. Platform player drives the clock and audio output. |
| Persistent video cache | Text-only cache with TTL and LRU limits, partial windows, voice-independent reuse; tested across filesystem reopen. |
| Site permissions, network hook, actual video overlay, tabCapture, PiP | Browser integration work for the later extension frontend, with source, event and playback contracts already exposed. |
| Accounts, wallet/quota, seat/lease, signed media URL service and vendor attestation | Future app/backend service concerns. This core works with configured providers and stable media identities. |
| Final video rendering and multimedia export | The headless runner exports VTT, cues, audio files and their schedule. Platform-specific final video muxing/mixing is a future renderer. |

The test suite checks media pipelines against local simulated service responses and real FFmpeg when installed. External provider accuracy, production credentials, site compatibility, and mobile/browser hardware execution require tests in their eventual host environments. Keep user audio and caption data scoped to the provider and media source they choose. Review specific service terms and disclose synthesized speech in frontend experiences where applicable.
