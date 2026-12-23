import { normalizeCues, parseCaptions, parseTimedYouTubeCaptions, slicePcm, type Cue, type Media, type PcmAudio, type VodSource } from "../../src/core/index.js";
import { reason, type DemoConfig, type VideoDiscovery } from "./shared.js";
import { openHlsCaptionSource, openSegmentedSource, type PageMediaFetcher } from "./segmented-source.js";

/** Injected into individual permitted frames. Keep this function self-contained. */
export function probePlayer(searchClosed = true): { score: number; duration: number; playing: boolean; playerIndex: number; closedShadowPlayer?: boolean } | undefined {
  type Probe = { score: number; duration: number; playing: boolean; playerIndex: number; closedShadowPlayer?: boolean };
  const openVideos: HTMLVideoElement[] = [];
  const closedVideos: HTMLVideoElement[] = [];
  const hosts: HTMLElement[] = [];
  const visit = (root: Document | ShadowRoot, closed: boolean) => {
    (closed ? closedVideos : openVideos).push(...root.querySelectorAll("video"));
    for (const element of root.querySelectorAll<HTMLElement>("*")) {
      if (element.shadowRoot) visit(element.shadowRoot, closed);
      else if (searchClosed && element instanceof HTMLElement) hosts.push(element);
    }
  };
  const pick = (videos: HTMLVideoElement[], closedShadowPlayer = false): Probe | undefined => {
    let best: Probe | undefined;
    for (const [playerIndex, el] of videos.entries()) {
      const rect = el.getBoundingClientRect();
      const width = Math.min(innerWidth, rect.right) - Math.max(0, rect.left);
      const height = Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top);
      const visible = width >= 120 && height >= 65 && getComputedStyle(el).visibility !== "hidden";
      const duration = Number.isFinite(el.duration) ? el.duration : 0;
      const playing = !el.paused && !el.ended && el.readyState >= 2;
      // Some custom players render through a canvas while the backing video
      // is hidden. Prefer visible media, but retain a playing backing element.
      if (!visible && !(playing && el.videoWidth > 0 && el.videoHeight > 0)) continue;
      const score = (visible ? width * height : 500) * (playing ? 1.3 : 1) * (duration > 0 ? 1.2 : 1) *
        (el.classList.contains("html5-main-video") ? 2 : 1);
      if (!best || score > best.score) best = { score, duration, playing, playerIndex, ...(closedShadowPlayer ? { closedShadowPlayer } : {}) };
    }
    return best;
  };
  const direct = pick(Array.from(document.querySelectorAll("video")));
  if (direct && direct.score > 30000 && (direct.playing || direct.duration > 0)) return direct;
  visit(document, false);
  const open = pick(openVideos);
  if (!searchClosed || open?.playing || (open && open.duration > 0 && open.score > 30000) ||
      typeof chrome === "undefined" || !chrome.dom?.openOrClosedShadowRoot) return open;
  // The browser exposes closed shadow roots to extension isolated worlds.
  // Keep their indices in a separate list, shared with discovery and overlay.
  for (let i = 0; i < hosts.length; i++) {
    try {
      const root = chrome.dom.openOrClosedShadowRoot(hosts[i]!);
      if (root?.mode === "closed") visit(root, true);
    } catch { /* A host may have been removed while scanning. */ }
  }
  const closed = pick(closedVideos, true);
  return closed && (!open || closed.score > open.score) ? closed : open;
}

/** Executed in the page's MAIN world so player metadata and ordinary media URLs are visible. */
export async function discoverVideo(language: string, preferCaptions: boolean, playerIndex?: number, closedShadowPlayer = false, allowOtherCaptionLanguages = false): Promise<VideoDiscovery> {
  type PlayerData = {
    captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: { baseUrl?: string; languageCode?: string; kind?: string }[] } };
    streamingData?: { formats?: { url?: string; mimeType?: string }[]; adaptiveFormats?: { url?: string; mimeType?: string }[] };
    videoDetails?: { isLive?: boolean; lengthSeconds?: string; videoId?: string };
  };
  type BiliSubtitle = { lan?: string; lan_doc?: string; subtitle_url?: string };
  type BiliVideoData = { duration?: number; subtitle?: { list?: BiliSubtitle[] } };
  type BiliPlayInfo = { data?: { dash?: { audio?: { baseUrl?: string; backupUrl?: string[] }[] };
    durl?: { url?: string; backup_url?: string[] }[] } };
  const globals = globalThis as typeof globalThis & {
    __playinfo__?: BiliPlayInfo;
    __INITIAL_STATE__?: { videoData?: BiliVideoData };
  };
  const isBilibili = /(^|\.)bilibili\.com$/i.test(location.hostname);
  const isPluralsight = /(^|\.)pluralsight\.com$/i.test(location.hostname);
  const biliVideo = isBilibili ? globals.__INITIAL_STATE__?.videoData : undefined;
  const biliPlayInfo = isBilibili ? globals.__playinfo__ : undefined;
  const findVideo = () => {
    const direct = playerIndex === undefined || closedShadowPlayer ? undefined : document.querySelectorAll("video")[playerIndex];
    if (direct) return direct;
    const open: HTMLVideoElement[] = [], closed: HTMLVideoElement[] = [], hosts: HTMLElement[] = [];
    const visit = (root: Document | ShadowRoot, inClosed: boolean) => {
      (inClosed ? closed : open).push(...root.querySelectorAll("video"));
      for (const element of root.querySelectorAll<HTMLElement>("*")) {
        if (element.shadowRoot) visit(element.shadowRoot, inClosed);
        else if (closedShadowPlayer && element instanceof HTMLElement) hosts.push(element);
      }
    };
    visit(document, false);
    if (closedShadowPlayer && chrome.dom?.openOrClosedShadowRoot) for (let i = 0; i < hosts.length; i++) {
      try { const root = chrome.dom.openOrClosedShadowRoot(hosts[i]!); if (root?.mode === "closed") visit(root, true); } catch { /* Removed host. */ }
    }
    const videos = closedShadowPlayer ? closed : open;
    return (playerIndex === undefined ? undefined : videos[playerIndex]) ??
      videos.find(video => video.classList.contains("html5-main-video")) ??
      videos.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  };
  let video = findVideo();
  for (let i = 0; i < 20 && (!video || Number.isNaN(video.duration) ||
      (isPluralsight && (!Number.isFinite(video.duration) || video.duration <= 0))); i++) {
    await new Promise(resolve => setTimeout(resolve, 200));
    video = findVideo();
  }
  const player = document.querySelector("#movie_player") as (HTMLElement & { getPlayerResponse?(): PlayerData }) | null;
  const playerResponse = player?.getPlayerResponse?.() ?? (globalThis as typeof globalThis & { ytInitialPlayerResponse?: PlayerData }).ytInitialPlayerResponse;
  const currentVideoId = /(^|\.)youtube\.com$/i.test(location.hostname) ? new URL(location.href).searchParams.get("v") : null;
  const response = currentVideoId && playerResponse?.videoDetails?.videoId && currentVideoId !== playerResponse.videoDetails.videoId ? undefined : playerResponse;
  type PlayerSource = { file?: string; type?: string };
  type JwItem = { file?: string; type?: string; sources?: PlayerSource[]; tracks?: { file?: string; kind?: string; label?: string; srclang?: string }[] };
  type Jw = { getPlaylistItem?(index?: number): JwItem; getPlaylistIndex?(): number; getPlaylist?(): JwItem[];
    getContainer?(): HTMLElement; getDuration?(): number; getAudioTracks?(): { language?: string }[]; getCurrentAudioTrack?(): number };
  const jwFactory = (globalThis as typeof globalThis & { jwplayer?: (id?: string) => Jw }).jwplayer;
  let jw: Jw | undefined;
  let item: JwItem | undefined;
  if (video && typeof jwFactory === "function") {
    const containerId = video.closest<HTMLElement>(".jwplayer[id]")?.id;
    // The default instance may refer to a different player (e.g. an ad).
    for (const id of containerId ? [containerId, undefined] : [undefined]) {
      try {
        const candidate = id === undefined ? jwFactory() : jwFactory(id);
        if (!candidate?.getContainer?.()?.contains(video)) continue;
        jw = candidate;
        const index = jw.getPlaylistIndex?.();
        item = jw.getPlaylistItem?.(index) ?? jw.getPlaylist?.()[index ?? 0];
        break;
      } catch { /* Continue with the matching player's native metadata. */ }
    }
  }
  let jwDuration = 0;
  try { jwDuration = jw?.getDuration?.() ?? 0; } catch { /* Player may still be initializing. */ }
  const duration = Number.isFinite(video?.duration) && (video?.duration ?? 0) > 0
    ? video!.duration : Number(response?.videoDetails?.lengthSeconds ?? biliVideo?.duration ?? jwDuration);
  const result: VideoDiscovery = { url: location.href, duration: Number.isFinite(duration) && duration > 0 &&
      video?.duration !== Infinity && !response?.videoDetails?.isLive ? duration : 0,
    position: video?.currentTime ?? 0, mediaUrls: [], manifestUrls: [],
    playerType: isPluralsight ? "Pluralsight" : /(^|\.)(dailymotion\.com|dmcdn\.net)$/i.test(location.hostname) ? "Dailymotion" : jw ? "JW Player" : isBilibili ? "Bilibili" : response ? "YouTube" : /(^|\.)douyin\.com$/i.test(location.hostname) ? "Douyin" : "HTML5",
    protectedMedia: Boolean(video?.mediaKeys) };
  if (!video || (!result.duration && !isPluralsight)) return result;
  const nativeAudioTracks = (video as HTMLVideoElement & { audioTracks?: ArrayLike<{ enabled: boolean; language?: string }> }).audioTracks;
  result.audioLanguage = nativeAudioTracks ? Array.from(nativeAudioTracks).find(track => track.enabled)?.language : undefined;
  try {
    result.audioLanguage = jw?.getAudioTracks?.()[jw.getCurrentAudioTrack?.() ?? -1]?.language || result.audioLanguage;
  } catch { /* Native media metadata is still available. */ }
  const wanted = language === "auto" ? "" : language.split("-")[0];
  if (preferCaptions) {
    const preferred = wanted || result.audioLanguage?.split("-")[0] || (isPluralsight ? "en" : "");
    const captionTracks = Array.from(video.querySelectorAll("track")).filter(t => ["captions", "subtitles"].includes(t.kind));
    // Use the actual track URL, including extensionless authenticated WebVTT
    // endpoints. Language settings from a previous video must not hide a
    // usable Pluralsight caption; its declared language is used for translation.
    const directTracks = captionTracks.flatMap(track => {
      try {
        const raw = track.getAttribute("src");
        if (!raw) return [];
        const url = new URL(raw, document.baseURI);
        if (!/^https?:$/.test(url.protocol)) return [];
        const pluralsightVtt = isPluralsight && url.origin === location.origin &&
          url.pathname.startsWith("/transcript/api/v1/caption/webvtt/");
        if (wanted && !track.srclang.toLowerCase().startsWith(wanted.toLowerCase()) && !pluralsightVtt) return [];
        const score = (pluralsightVtt ? 4 : 0) + (preferred && track.srclang.toLowerCase().startsWith(preferred.toLowerCase()) ? 2 : 0) +
          (track.srclang.toLowerCase().startsWith("en") ? 1 : 0);
        return [{ url: url.href, language: track.srclang || undefined, score }];
      } catch { return []; }
    });
    result.captionTracks = directTracks.sort((a, b) => b.score - a.score).slice(0, 4).map(({ url, language }) => ({ url, language }));
    // Declared Pluralsight tracks are read in the player frame by the VOD
    // resolver, before any HLS audio or ASR work. No native CC toggle is needed.
    const pluralsightTrack = isPluralsight ? result.captionTracks.find(track =>
      new URL(track.url).pathname.startsWith("/transcript/api/v1/caption/webvtt/")) : undefined;
    const nativeTracks = Array.from(video.textTracks).sort((a, b) =>
      Number(Boolean(preferred && b.language.startsWith(preferred))) - Number(Boolean(preferred && a.language.startsWith(preferred))));
    for (const track of nativeTracks) {
      if (!result.duration) break;
      if (wanted && track.language && !track.language.startsWith(wanted)) continue;
      if (!["captions", "subtitles"].includes(track.kind)) continue;
      const element = Array.from(video.querySelectorAll("track")).find(element => element.track === track);
      const loadHiddenTrack = isPluralsight && !pluralsightTrack && !!element && track.mode === "disabled";
      try {
        // A disabled HTML track may not load its VTT until captions are enabled.
        // Hidden mode loads the track without displaying a second subtitle overlay.
        if (loadHiddenTrack) {
          track.mode = "hidden";
          for (let i = 0; i < 10 && element.readyState < 2; i++) await new Promise(resolve => setTimeout(resolve, 150));
        }
        if (!track.cues?.length) continue;
        const loaded = element?.readyState === 2;
        const finalCue = track.cues[track.cues.length - 1];
        // Dynamic live text tracks can expose only the currently displayed cues.
        if (!loaded && (!finalCue || finalCue.endTime < result.duration - 10)) continue;
        result.captions = Array.from(track.cues).filter(c => "text" in c).map((cue, i) =>
          ({ id: "track-" + i, start: cue.startTime, end: cue.endTime, text: (cue as VTTCue).text }));
        if (result.captions.length) { result.sourceLanguage = track.language || undefined; return result; }
      } finally { if (loadHiddenTrack && track.mode === "hidden") track.mode = "disabled"; }
    }
    if (pluralsightTrack) {
      try {
        const request = await fetch(pluralsightTrack.url, { credentials: "same-origin",
          headers: { Accept: "text/vtt, text/plain;q=0.9, */*;q=0.1" }, signal: AbortSignal.timeout(8000) });
        if (request.ok && Number(request.headers.get("content-length")) <= 4 * 1024 * 1024) {
          const text = (await request.text()).trimStart();
          if (text.length <= 4 * 1024 * 1024 && text.startsWith("WEBVTT") && text.includes("-->")) {
            result.captionPayload = text;
            result.captionFormat = "vtt";
            result.sourceLanguage = pluralsightTrack.language;
          }
        } else await request.body?.cancel();
      } catch { /* The resolver retries the declared track in the same player document. */ }
    }
    const tracks = response?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
    const ordered = tracks.filter(track => track.baseUrl && (!wanted || track.languageCode?.startsWith(wanted) || allowOtherCaptionLanguages))
      .sort((a, b) => {
        const score = (track: typeof a) => Number(Boolean(preferred && track.languageCode?.startsWith(preferred))) * 4 + Number(track.kind !== "asr");
        return score(b) - score(a);
      });
    if (!result.captionPayload && ordered.length) {
      const deadline = Date.now() + (allowOtherCaptionLanguages ? 10000 : 4000);
      for (const track of ordered.slice(0, 5)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        try {
          const url = new URL(track.baseUrl!, location.href);
          url.searchParams.set("fmt", "json3");
          const request = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(Math.min(3500, remaining)) });
          if (!request.ok) { await request.body?.cancel(); continue; }
          const payload = await request.text();
          const data = JSON.parse(payload);
          if (!Array.isArray(data.events) || !data.events.some((event: { segs?: { utf8?: string }[] }) => event.segs?.some(seg => seg.utf8?.trim()))) continue;
          result.captionPayload = payload;
          result.captionFormat = "youtube-json3";
          result.sourceLanguage = track.languageCode;
          break;
        } catch { /* Some declared YouTube tracks return an empty or rate-limited response. */ }
      }
    }
    const localTrack = captionTracks.find(t => preferred && t.srclang.startsWith(preferred)) ?? (!wanted ? captionTracks[0] : undefined);
    const jwTrack = item?.tracks?.find(t => ["captions", "subtitles"].includes(t.kind || "") &&
      (!wanted || t.label?.toLowerCase().startsWith(wanted)));
    const captionUrl = (!pluralsightTrack ? localTrack?.src : undefined) || jwTrack?.file;
    if (captionUrl && !result.captionPayload) {
      try {
        const url = new URL(captionUrl, location.href);
        const request = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(3500) });
        const payload = request.ok ? await request.text() : "";
        if (payload.trim()) {
          result.captionPayload = payload;
          result.sourceLanguage = localTrack?.srclang || undefined;
        }
      } catch { /* Other source adapters can supply the full transcript. */ }
    }
    if (!result.captionPayload && !result.captions?.length && isBilibili) {
      const subtitleTracks = biliVideo?.subtitle?.list ?? [];
      const selectedSubtitle = subtitleTracks.find(track => wanted && track.lan?.startsWith(wanted)) ??
        (wanted ? undefined : subtitleTracks[0]);
      if (selectedSubtitle?.subtitle_url) {
        try {
          const subtitleUrl = new URL(selectedSubtitle.subtitle_url, location.href);
          const request = await fetch(subtitleUrl, { credentials: "include", signal: AbortSignal.timeout(3500) });
          const payload = request.ok ? await request.text() : "";
          if (payload.trim()) {
            result.captionPayload = payload;
            result.captionFormat = "bilibili-json";
            result.sourceLanguage = selectedSubtitle.lan || undefined;
          }
        } catch { /* Audio prefetch or live capture can still be used. */ }
      }
    }
  }
  const formats = [...(response?.streamingData?.adaptiveFormats ?? []), ...(response?.streamingData?.formats ?? [])];
  const biliAudio = (biliPlayInfo?.data?.dash?.audio ?? []).flatMap(track =>
    [track.baseUrl || "", ...(track.backupUrl ?? [])]);
  const biliMultiplexed = (biliPlayInfo?.data?.durl ?? []).flatMap(part =>
    [part.url || "", ...(part.backup_url ?? [])]);
  const manifest = (url: string) => /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(url);
  const sourceTypeIsManifest = (type?: string) => /^(?:hls|dash|m3u8|mpd)$|mpegurl|dash\+xml/i.test(type ?? "");
  const typedSources: PlayerSource[] = [
    ...(item?.sources ?? []), { file: item?.file, type: item?.type },
    ...Array.from(video.querySelectorAll("source")).map(s => ({ file: s.src, type: s.type }))
  ];
  const typedManifests = typedSources.filter(s => s.file && sourceTypeIsManifest(s.type)).flatMap(s => {
    try { const url = new URL(s.file!, location.href); return /^https?:$/.test(url.protocol) ? [url.href] : []; }
    catch { return []; }
  });
  const direct = [video.currentSrc, video.src, ...Array.from(video.querySelectorAll("source")).map(s => s.src),
    item?.file || "", ...(item?.sources ?? []).map(s => s.file || ""),
    ...formats.filter(f => f.mimeType?.startsWith("audio/")).map(f => f.url || ""),
    ...formats.filter(f => f.mimeType?.startsWith("video/mp4")).map(f => f.url || ""),
    ...biliAudio, ...biliMultiplexed];
  const urls = direct.filter(Boolean).flatMap(raw => {
    try { const url = new URL(raw, location.href); return /^https?:$/.test(url.protocol) ? [url.href] : []; }
    catch { return []; }
  });
  const observed = performance.getEntriesByType("resource").map(entry => entry.name)
    .filter(url => /^https?:\/\//i.test(url) && manifest(url)).reverse();
  result.manifestUrls = Array.from(new Set([...typedManifests, ...urls.filter(manifest), ...observed])).slice(0, 16);
  result.mediaUrls = Array.from(new Set(urls.filter(url => !manifest(url) && !typedManifests.includes(url)))).slice(0, 6);
  return result;
}

function captionSource(media: Media & { durationSec: number }, cues: Cue[], useCaptionExtent = false): VodSource | undefined {
  const normalized = normalizeCues(cues);
  if (!normalized.length) return undefined;
  // A full clip-specific VTT can be processed before MSE publishes its final
  // duration. Its last cue defines the translation horizon; playback can
  // continue normally through any trailing silence.
  const durationSec = media.durationSec > 0 ? media.durationSec : useCaptionExtent ?
    normalized.reduce((end, cue) => Math.max(end, cue.end), 0) : 0;
  if (!(durationSec > 0)) return undefined;
  return { kind: "captions", media: { ...media, durationSec }, async readCues() { return normalized; } };
}

async function readDeclaredCaptionTrack(track: NonNullable<VideoDiscovery["captionTracks"]>[number],
  media: Media & { durationSec: number }, signal: AbortSignal, pageFetch?: PageMediaFetcher): Promise<VodSource> {
  const limit = 4 * 1024 * 1024;
  let bytes: ArrayBuffer | Uint8Array;
  if (pageFetch) {
    // Authenticated same-origin caption URLs should be requested by the actual
    // player document. The offscreen document does not need its session cookies.
    bytes = (await pageFetch({ url: track.url, caption: true }, limit, signal)).data;
  } else {
    const response = await fetch(track.url, { credentials: "omit", signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      headers: { Accept: "text/vtt, text/plain;q=0.9, */*;q=0.1" } });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Caption request returned HTTP ${response.status}`); }
    bytes = await readLimited(response, limit);
  }
  const text = new TextDecoder().decode(bytes).trimStart();
  if (!text.startsWith("WEBVTT") && !text.includes("-->")) throw new Error("Caption response is not WebVTT/SRT");
  const cues = parseCaptions(text, "vtt");
  if (!cues.length) throw new Error("Caption file contains no timed cues");
  if (media.durationSec > 0 && cues.some(cue => cue.end > media.durationSec + 2)) throw new Error("Caption timestamps exceed the active video duration");
  const source = captionSource({ ...media, sourceLanguage: track.language || media.sourceLanguage }, cues, true);
  if (!source) throw new Error("Caption file contains no usable video timeline");
  return source;
}

async function readLimited(response: Response, limit: number): Promise<ArrayBuffer> {
  if (!response.ok || !response.body) throw new Error("Media URL is unavailable");
  if (Number(response.headers.get("content-length")) > limit) throw new Error("Media is too large for browser decoding");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.length;
      if (size > limit) throw new Error("Media is too large for browser decoding");
      chunks.push(item.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes.buffer;
}

async function directAudio(url: string, media: Media & { durationSec: number }, signal: AbortSignal): Promise<VodSource> {
  const audio = new AudioContext({ sampleRate: 16000 });
  try {
    const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
    const decoded = await audio.decodeAudioData(await readLimited(response, 64 * 1024 * 1024));
    if (decoded.duration < media.durationSec - 0.5 || Math.abs(decoded.duration - media.durationSec) > 2)
      throw new Error("Audio does not match video duration");
    const samples = new Float32Array(decoded.length);
    for (let channel = 0; channel < decoded.numberOfChannels; channel++) {
      const data = decoded.getChannelData(channel);
      for (let i = 0; i < samples.length; i++) samples[i] = samples[i]! + data[i]! / decoded.numberOfChannels;
    }
    const pcm: PcmAudio = { samples, sampleRate: decoded.sampleRate, startSec: 0 };
    return { kind: "vod-audio", media, async read(start, end, sig) {
      if (sig.aborted) throw sig.reason;
      return slicePcm(pcm, start, end);
    } };
  } finally { await audio.close().catch(() => {}); }
}

const bridge = "http://127.0.0.1:20129";
async function bridgeRequest(path: string, body: unknown, signal: AbortSignal, timeout: number): Promise<Response> {
  const response = await fetch(bridge + path, { method: "POST",
    headers: { "Content-Type": "application/json", "X-TransVideo-Extension": "1" }, body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || "Media bridge request failed");
  return response;
}

async function progressiveAudio(url: string, discovery: VideoDiscovery, media: Media & { durationSec: number },
  signal: AbortSignal): Promise<VodSource> {
  // Confirm that the selected URL is accessible and really supports byte ranges
  // using the extension's normal network permission before opening the relay.
  const probe = await fetch(url, { headers: { Range: "bytes=0-0" }, credentials: "omit",
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
  const mime = probe.headers.get("content-type")?.split(";")[0] ?? "";
  const finalUrl = probe.url || url;
  const range = probe.headers.get("content-range");
  await probe.body?.cancel();
  if (probe.status !== 206 || !/^bytes 0-0\/\d+$/.test(range ?? "") ||
      !/^(video|audio)\/(mp4|webm)$/.test(mime))
    throw new Error("Direct media does not expose a supported byte-range source");
  const open = async (sig: AbortSignal) => {
    const result = await (await bridgeRequest("/open-progressive", {
      url: finalUrl, pageUrl: discovery.url, duration: media.durationSec, mime
    }, sig, 5000)).json() as { id: string };
    return result.id;
  };
  let id = await open(signal);
  let openedAt = Date.now();
  const source: VodSource = { kind: "vod-audio", media, async read(start, end, sig) {
    if (Date.now() - openedAt > 8 * 60 * 1000) {
      id = await open(sig);
      openedAt = Date.now();
    }
    const response = await bridgeRequest("/pcm", { id, start, end }, sig, 47000);
    const data = await response.arrayBuffer();
    if (!data.byteLength || data.byteLength % 4) throw new Error("Invalid progressive audio interval");
    const pcm = new Float32Array(data);
    const expected = Math.round((end - start) * 16000);
    if (Math.abs(pcm.length - expected) > 1600) throw new Error("Progressive audio does not match requested interval");
    const samples = new Float32Array(expected);
    samples.set(pcm.subarray(0, expected));
    return { samples, sampleRate: 16000, startSec: start };
  } };
  const start = Math.min(discovery.position, Math.max(0, media.durationSec - 0.15));
  await source.read(start, Math.min(start + 0.25, media.durationSec), signal);
  return source;
}

/** A finite VOD source reads future audio without playing the visible video. */
export async function resolveVodSource(discovery: VideoDiscovery, config: DemoConfig, media: Media,
  signal: AbortSignal, onProtocol: (protocol: string) => void = () => {}, pageFetch?: PageMediaFetcher,
  options: { preferHlsCaptions?: boolean; allowOtherCaptionLanguages?: boolean } = {}): Promise<VodSource | undefined> {
  const finiteDuration = discovery.duration > 0 && Number.isFinite(discovery.duration);
  const tracks = (discovery.captionTracks ?? []).filter(track => finiteDuration || (discovery.playerType === "Pluralsight" &&
    new URL(track.url).origin === new URL(discovery.url).origin && new URL(track.url).pathname.startsWith("/transcript/api/v1/caption/webvtt/")));
  if (!finiteDuration && (config.mode === "audio" || !tracks.length)) return undefined;
  const vodMedia = { ...media, id: discovery.url, durationSec: finiteDuration ? discovery.duration : 0,
    sourceLanguage: discovery.sourceLanguage || config.sourceLanguage };
  let captionFailure: string | undefined;
  if (config.mode !== "audio") {
    let cues = discovery.captions ?? [];
    if (!cues.length && discovery.captionPayload) {
      try {
        const payload = discovery.captionPayload;
        cues = discovery.captionFormat === "youtube-json3" ? parseTimedYouTubeCaptions(payload) : discovery.captionFormat ? parseCaptions(payload, discovery.captionFormat) :
          typeof payload === "string" && payload.trim().startsWith("{")
          ? parseTimedYouTubeCaptions(payload) : parseCaptions(payload);
        if (finiteDuration && discovery.captionFormat === "vtt" && cues.some(cue => cue.end > discovery.duration + 2)) cues = [];
      } catch { /* An unusable caption response falls back to audio. */ }
    }
    const fromCaptions = captionSource(vodMedia, cues, !finiteDuration && discovery.captionFormat === "vtt");
    if (fromCaptions) {
      let protocol = "Captions";
      if (discovery.playerType === "Pluralsight") protocol = discovery.captionFormat === "vtt" ?
        `Pluralsight WebVTT${discovery.sourceLanguage ? ` (${discovery.sourceLanguage})` : ""}` : "Pluralsight captions";
      onProtocol(protocol);
      return fromCaptions;
    }
    for (const track of tracks) {
      try {
        const source = await readDeclaredCaptionTrack(track, vodMedia, signal, pageFetch);
        onProtocol(`${discovery.playerType === "Pluralsight" ? "Pluralsight " : ""}WebVTT${track.language ? ` (${track.language})` : ""}`);
        return source;
      } catch (error) {
        if (signal.aborted) throw error;
        captionFailure ??= `Caption track${track.language ? ` (${track.language})` : ""}: ${reason(error)}`;
      }
    }
    if (!finiteDuration) throw new Error(captionFailure ?? "No complete Pluralsight caption track is available while video duration is unknown");
    if (discovery.manifestUrls?.length && (options.preferHlsCaptions || discovery.playerType === "Pluralsight" || config.mode === "captions")) {
      const hlsCaptions = await openHlsCaptionSource(discovery, vodMedia, config.sourceLanguage, signal, pageFetch);
      if (hlsCaptions) { onProtocol("HLS captions"); return hlsCaptions; }
    }
  }
  if (discovery.protectedMedia) throw new Error(captionFailure ?? "This player uses protected media. Use an available caption track.");
  // The local media adapter supports public YouTube audio ranges and caption tracks.
  try {
    const url = new URL(discovery.url);
    if (["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"].includes(url.hostname)) {
      const resolved = await (await bridgeRequest("/open", { url: discovery.url, language: config.sourceLanguage,
        preferCaptions: config.mode !== "audio", allowOtherCaptionLanguages: options.allowOtherCaptionLanguages }, signal,
        options.allowOtherCaptionLanguages ? 65000 : 17000)).json() as
        { id: string; duration: number; captions?: unknown; captionFormat?: "youtube-json3" | "vtt"; sourceLanguage?: string };
      const resolvedMedia = { ...vodMedia, sourceLanguage: resolved.sourceLanguage || vodMedia.sourceLanguage };
      if (Math.abs(resolved.duration - discovery.duration) > 3) throw new Error("Resolved media duration differs from video");
      if (config.mode !== "audio" && resolved.captions) {
        const source = captionSource(resolvedMedia, resolved.captionFormat === "vtt" ? parseCaptions(resolved.captions, "vtt") : parseTimedYouTubeCaptions(resolved.captions));
        if (source) { onProtocol("YouTube captions"); return source; }
      }
      if (config.mode !== "captions") {
        let id = resolved.id;
        onProtocol("YouTube audio");
        return { kind: "vod-audio", media: resolvedMedia, async read(start, end, sig) {
          let response: Response;
          try { response = await bridgeRequest("/pcm", { id, start, end }, sig, 47000); }
          catch (error) {
            if (sig.aborted) throw error;
            const refreshed = await (await bridgeRequest("/open", { url: discovery.url, language: config.sourceLanguage,
              preferCaptions: false, refresh: true }, sig, 50000)).json() as { id: string };
            id = refreshed.id;
            response = await bridgeRequest("/pcm", { id, start, end }, sig, 47000);
          }
          const bytes = await response.arrayBuffer();
          if (!bytes.byteLength || bytes.byteLength % 4) throw new Error("Invalid PCM interval");
          return { samples: new Float32Array(bytes), sampleRate: 16000, startSec: start };
        } };
      }
    }
  } catch (error) { if (signal.aborted) throw error; }
  if (config.mode === "captions") {
    if (captionFailure) throw new Error(captionFailure);
    return undefined;
  }
  let segmentedError: unknown;
  if (discovery.manifestUrls?.length) {
    try { return await openSegmentedSource(discovery, vodMedia, signal, onProtocol, pageFetch); }
    catch (error) { if (signal.aborted) throw error; segmentedError = error; }
  }
  let directError: unknown;
  for (const url of discovery.mediaUrls) {
    try { const source = await progressiveAudio(url, discovery, vodMedia, signal); onProtocol("MP4/WebM Range"); return source; }
    catch (error) { if (signal.aborted) throw error; directError ??= error; }
    try { const source = await directAudio(url, vodMedia, signal); onProtocol("Direct media"); return source; }
    catch (error) { if (signal.aborted) throw error; directError = error; }
  }
  if (captionFailure) throw new Error([captionFailure, segmentedError ? `HLS/DASH: ${reason(segmentedError)}` :
    directError ? `Direct media: ${reason(directError)}` : undefined].filter(Boolean).join("; "));
  if (segmentedError) throw segmentedError;
  if (directError) throw new Error(`Direct media unavailable: ${reason(directError)}`);
  return undefined;
}
