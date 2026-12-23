import { normalizeCues, parseCaptions, parseTimedYouTubeCaptions, slicePcm, type Cue, type Media, type PcmAudio, type VodSource } from "../../src/core/index.js";
import type { DemoConfig, VideoDiscovery } from "./shared.js";

/** Executed in the page's MAIN world so player metadata and ordinary media URLs are visible. */
export async function discoverVideo(language: string, preferCaptions: boolean): Promise<VideoDiscovery> {
  type PlayerData = {
    captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: { baseUrl?: string; languageCode?: string; kind?: string }[] } };
    streamingData?: { formats?: { url?: string; mimeType?: string }[]; adaptiveFormats?: { url?: string; mimeType?: string }[] };
    videoDetails?: { isLive?: boolean; lengthSeconds?: string };
  };
  const findVideo = () => document.querySelector<HTMLVideoElement>("video.html5-main-video") ??
    Array.from(document.querySelectorAll("video")).sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  let video = findVideo();
  for (let i = 0; i < 20 && (!video || Number.isNaN(video.duration)); i++) {
    await new Promise(resolve => setTimeout(resolve, 200));
    video = findVideo();
  }
  const player = document.querySelector("#movie_player") as (HTMLElement & { getPlayerResponse?(): PlayerData }) | null;
  const response = player?.getPlayerResponse?.() ?? (globalThis as typeof globalThis & { ytInitialPlayerResponse?: PlayerData }).ytInitialPlayerResponse;
  const duration = Number.isFinite(video?.duration) && (video?.duration ?? 0) > 0
    ? video!.duration : Number(response?.videoDetails?.lengthSeconds ?? 0);
  const result: VideoDiscovery = { url: location.href, duration: Number.isFinite(duration) && !response?.videoDetails?.isLive ? duration : 0,
    position: video?.currentTime ?? 0, mediaUrls: [] };
  if (!video || !result.duration) return result;
  const wanted = language === "auto" ? "" : language.split("-")[0];
  if (preferCaptions) {
    for (const track of video.textTracks) {
      if (wanted && track.language && !track.language.startsWith(wanted)) continue;
      if (!track.cues?.length || !["captions", "subtitles"].includes(track.kind)) continue;
      const loaded = Array.from(video.querySelectorAll("track")).some(element => element.track === track && element.readyState === 2);
      const finalCue = track.cues[track.cues.length - 1];
      // Dynamic live text tracks can expose only the currently displayed cues.
      if (!loaded && (!finalCue || finalCue.endTime < result.duration - 10)) continue;
      result.captions = Array.from(track.cues).filter(c => "text" in c).map((cue, i) =>
        ({ id: "track-" + i, start: cue.startTime, end: cue.endTime, text: (cue as VTTCue).text }));
      if (result.captions.length) { result.sourceLanguage = track.language || undefined; return result; }
    }
    const tracks = response?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
    const picked = tracks.find(t => wanted && t.languageCode?.startsWith(wanted)) ??
      (wanted ? undefined : tracks.find(t => t.kind === "asr") ?? tracks[0]);
    const localTrack = Array.from(video.querySelectorAll("track")).find(t => !wanted || t.srclang.startsWith(wanted));
    const captionUrl = picked?.baseUrl || localTrack?.src;
    if (captionUrl) {
      try {
        const url = new URL(captionUrl, location.href);
        if (picked) url.searchParams.set("fmt", "json3");
        const request = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(3500) });
        const payload = request.ok ? await request.text() : "";
        if (payload.trim()) {
          result.captionPayload = payload;
          result.sourceLanguage = picked?.languageCode || localTrack?.srclang || undefined;
        }
      } catch { /* Other source adapters can supply the full transcript. */ }
    }
  }
  const formats = [...(response?.streamingData?.adaptiveFormats ?? []), ...(response?.streamingData?.formats ?? [])];
  const direct = [video.currentSrc, video.src, ...Array.from(video.querySelectorAll("source")).map(s => s.src),
    ...formats.filter(f => f.mimeType?.startsWith("audio/")).map(f => f.url || ""),
    ...formats.filter(f => f.mimeType?.startsWith("video/mp4")).map(f => f.url || "")];
  result.mediaUrls = Array.from(new Set(direct.filter(url => /^https?:\/\//i.test(url)))).slice(0, 4);
  return result;
}

function captionSource(media: Media & { durationSec: number }, cues: Cue[]): VodSource | undefined {
  const normalized = normalizeCues(cues);
  if (!normalized.length) return undefined;
  return { kind: "captions", media, async readCues() { return normalized; } };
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

/** A finite VOD source reads future audio without playing the visible video. */
export async function resolveVodSource(discovery: VideoDiscovery, config: DemoConfig, media: Media,
  signal: AbortSignal): Promise<VodSource | undefined> {
  if (!(discovery.duration > 0) || !Number.isFinite(discovery.duration)) return undefined;
  const vodMedia = { ...media, id: discovery.url, durationSec: discovery.duration,
    sourceLanguage: discovery.sourceLanguage || config.sourceLanguage };
  if (config.mode !== "audio") {
    let cues = discovery.captions ?? [];
    if (!cues.length && discovery.captionPayload) {
      try {
        const payload = discovery.captionPayload;
        cues = typeof payload === "string" && payload.trim().startsWith("{")
          ? parseTimedYouTubeCaptions(payload) : parseCaptions(payload);
      } catch { /* An unusable caption response falls back to audio. */ }
    }
    const fromCaptions = captionSource(vodMedia, cues);
    if (fromCaptions) return fromCaptions;
  }
  // The local media adapter supports public YouTube audio ranges and caption tracks.
  try {
    const url = new URL(discovery.url);
    if (["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"].includes(url.hostname)) {
      const resolved = await (await bridgeRequest("/open", { url: discovery.url, language: config.sourceLanguage,
        preferCaptions: config.mode !== "audio" }, signal, 17000)).json() as
        { id: string; duration: number; captions?: unknown; sourceLanguage?: string };
      const resolvedMedia = { ...vodMedia, sourceLanguage: resolved.sourceLanguage || vodMedia.sourceLanguage };
      if (Math.abs(resolved.duration - discovery.duration) > 3) throw new Error("Resolved media duration differs from video");
      if (config.mode !== "audio" && resolved.captions) {
        const source = captionSource(resolvedMedia, parseTimedYouTubeCaptions(resolved.captions));
        if (source) return source;
      }
      if (config.mode !== "captions") {
        let id = resolved.id;
        return { kind: "vod-audio", media: resolvedMedia, async read(start, end, sig) {
          let response: Response;
          try { response = await bridgeRequest("/pcm", { id, start, end }, sig, 47000); }
          catch (error) {
            if (sig.aborted) throw error;
            const refreshed = await (await bridgeRequest("/open", { url: discovery.url, language: config.sourceLanguage,
              preferCaptions: config.mode !== "audio", refresh: true }, sig, 17000)).json() as { id: string };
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
  if (config.mode === "captions") return undefined;
  for (const url of discovery.mediaUrls) {
    try { return await directAudio(url, vodMedia, signal); }
    catch (error) { if (signal.aborted) throw error; }
  }
  return undefined;
}
