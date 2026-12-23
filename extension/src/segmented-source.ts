import { createSegmentedVodSource, normalizeCues, parseHlsPlaylist, parseSrtVtt, type Cue, type HlsPlaylist, type Media,
  type MediaResource, type MediaSegment, type VodAudioSource, type VodSource } from "../../src/core/index.js";
import type { VideoDiscovery } from "./shared.js";

const manifestLimit = 4 * 1024 * 1024;
const segmentLimit = 32 * 1024 * 1024;

type MediaBytes = { data: Uint8Array; url: string };
type MediaReader = (resource: MediaResource, signal: AbortSignal, limit?: number, manifest?: boolean) => Promise<MediaBytes>;
export type PageMediaResource = MediaResource & { caption?: boolean };
export type PageMediaFetcher = (resource: PageMediaResource, limit: number, signal: AbortSignal) => Promise<MediaBytes>;
export type PageMediaResult = { data: string; url: string } | { error: string };

/** Runs in the selected player's MAIN world. Keep the function self-contained. */
export async function readPageMedia(resource: PageMediaResource, limit: number): Promise<PageMediaResult> {
  try {
    const url = new URL(resource.url);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error("Unsupported media URL");
    const range = resource.range;
    const response = await fetch(url, { credentials: "same-origin", signal: AbortSignal.timeout(12000),
      headers: { ...(range ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {}),
        ...(resource.caption ? { Accept: "text/vtt, text/plain;q=0.9, */*;q=0.1" } : {}) } });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`Player media request returned HTTP ${response.status}`);
    }
    if (range && (response.status !== 206 || !response.headers.get("content-range")?.startsWith(`bytes ${range.offset}-${range.offset + range.length - 1}/`))) {
      await response.body.cancel();
      throw new Error("Player media request did not honor the requested byte range");
    }
    if (Number(response.headers.get("content-length")) > limit) {
      await response.body.cancel();
      throw new Error("Media resource exceeds size limit");
    }
    const reader = response.body.getReader();
    const parts: string[] = [];
    let size = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > limit) throw new Error("Media resource exceeds size limit");
        for (let i = 0; i < chunk.value.length; i += 16384)
          parts.push(String.fromCharCode(...chunk.value.subarray(i, i + 16384)));
      }
    } finally { await reader.cancel().catch(() => {}); }
    if (range && size !== range.length) throw new Error("Incomplete media byte range");
    return { data: btoa(parts.join("")), url: response.url || url.href };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Player media request failed" };
  }
}

async function bytes(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Media source returned HTTP ${response.status}`);
  }
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body.cancel();
    throw new Error("Media resource exceeds size limit");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > limit) throw new Error("Media resource exceeds size limit");
      chunks.push(next.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const output = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { output.set(chunk, at); at += chunk.length; }
  return output;
}

async function fetchResource(resource: MediaResource, signal: AbortSignal, limit = segmentLimit): Promise<MediaBytes> {
  const url = new URL(resource.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("Unsupported media URL");
  const range = resource.range;
  if (range && range.length > limit) throw new Error("Media byte range exceeds size limit");
  const response = await fetch(url, { credentials: "omit", signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
    headers: range ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {} });
  if (range && (response.status !== 206 ||
    !response.headers.get("content-range")?.startsWith(`bytes ${range.offset}-${range.offset + range.length - 1}/`))) {
    await response.body?.cancel();
    throw new Error("Media server did not honor the requested byte range");
  }
  const data = await bytes(response, limit);
  if (range && data.length !== range.length) throw new Error("Incomplete media byte range");
  return { data, url: response.url || url.href };
}

function mediaReader(pageFetch?: PageMediaFetcher): MediaReader {
  const preferPage = new Set<string>();
  return async (resource, signal, limit = segmentLimit, manifest = false) => {
    const host = new URL(resource.url).origin;
    const validate = (result: MediaBytes) => {
      const head = new TextDecoder().decode(result.data.subarray(0, manifest ? 8192 : 128)).trimStart();
      if (/^(?:<!doctype\s+html|<html[\s>])/i.test(head)) throw new Error("Media response contains an HTML page");
      if (manifest) {
        if (!head.startsWith("#EXTM3U") && !/<(?:[\w-]+:)?MPD(?:\s|>)/i.test(head))
          throw new Error("Media response is not an HLS or DASH manifest");
      }
      return result;
    };
    const attempts = pageFetch ? (preferPage.has(host) ? [true, false] : [false, true]) : [false];
    const failures: string[] = [];
    for (const inPage of attempts) {
      try {
        const result = validate(await (inPage ? pageFetch!(resource, limit, signal) : fetchResource(resource, signal, limit)));
        if (inPage) preferPage.add(host);
        else preferPage.delete(host);
        return result;
      } catch (error) {
        if (signal.aborted) throw error;
        failures.push(`${inPage ? "Player" : "Extension"}: ${error instanceof Error ? error.message : "media request failed"}`);
      }
    }
    throw new Error(failures.join("; "));
  };
}

function durationMatches(actual: number, expected: number): boolean {
  return Math.abs(actual - expected) <= Math.max(0.25, Math.min(1.5, expected * 0.002));
}

async function readManifest(url: string, signal: AbortSignal, read: MediaReader): Promise<{ text: string; url: string }> {
  const resource = await read({ url }, signal, manifestLimit, true);
  return { text: new TextDecoder().decode(resource.data), url: resource.url };
}

/** Only accept full, finite WebVTT subtitle tracks with a verified media timeline. */
export async function openHlsCaptionSource(discovery: VideoDiscovery, media: Media & { durationSec: number },
  language: string, signal: AbortSignal, pageFetch?: PageMediaFetcher): Promise<VodSource | undefined> {
  const read = mediaReader(pageFetch);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  const decoder = new TextDecoder();
  const candidates = discovery.manifestUrls?.slice(0, 10) ?? [];
  for (let offset = 0; offset < candidates.length && !deadline.aborted; offset += 3) {
    const results = await Promise.allSettled(candidates.slice(offset, offset + 3).map(url => readManifest(url, deadline, read)));
    for (const result of results) {
      if (result.status !== "fulfilled" || !result.value.text.trimStart().startsWith("#EXTM3U")) continue;
      try {
        const root = parseHlsPlaylist(result.value.text, result.value.url);
        const groups = new Set(root.variants.map(variant => variant.subtitleGroup).filter(Boolean));
        const tracks = (root.subtitles ?? []).filter(track => !groups.size || groups.has(track.group));
        const wanted = (language === "auto" ? discovery.audioLanguage || "en" : language).toLowerCase().split("-")[0];
        const matches = tracks.filter(track => track.language?.toLowerCase().split("-")[0] === wanted);
        const selected = matches.sort((a, b) => Number(b.default) - Number(a.default))[0] ??
          (language === "auto" ? tracks.find(track => track.default) ?? tracks[0] : undefined);
        if (!selected) continue;
        const playlist = await readManifest(selected.url, deadline, read);
        const index = parseHlsPlaylist(playlist.text, playlist.url);
        if (!index.finite || index.encrypted || index.discontinuities || !durationMatches(index.durationSec, discovery.duration) ||
            !index.segments.length || index.segments.length > 600 || index.segments.some(segment => segment.gap)) continue;
        const unique = new Map<string, Cue>();
        const headers = new Map<string, Promise<string>>();
        const load = async (segment: MediaSegment) => {
          let text = decoder.decode((await read(segment, deadline, manifestLimit)).data);
          if (!text.trimStart().startsWith("WEBVTT") && segment.init) {
            const key = JSON.stringify(segment.init);
            let header = headers.get(key);
            if (!header) {
              header = read(segment.init, deadline, manifestLimit).then(value => decoder.decode(value.data));
              headers.set(key, header);
            }
            text = `${await header}\n\n${text}`;
          }
          if (!text.trimStart().startsWith("WEBVTT")) throw new Error("Subtitle segment is not WebVTT");
          const timestampMap = text.match(/^X-TIMESTAMP-MAP\s*=([^\r\n]+)/mi)?.[1];
          let shift = 0;
          if (timestampMap) {
            const local = timestampMap.match(/LOCAL:([\d:.]+)/i)?.[1];
            const ticks = timestampMap.match(/MPEGTS:(\d+)/i)?.[1];
            if (!local || !ticks) throw new Error("Invalid WebVTT timestamp map");
            const localSec = local.split(":").reduce((time, part) => time * 60 + Number(part), 0);
            const mediaSec = Number(ticks) / 90000;
            shift = mediaSec - localSec;
            // Nonzero MPEG timestamp origins require the audio PTS origin. A
            // segment-local map can be used when its media time agrees with the index.
            if (!Number.isFinite(shift) || (Math.abs(shift) > 0.05 && Math.abs(mediaSec - segment.startSec) > 0.15))
              throw new Error("WebVTT timestamp map needs the player presentation origin");
          }
          const cues = parseSrtVtt(text).map(cue => ({ ...cue, start: cue.start + shift, end: cue.end + shift }));
          for (const cue of cues) {
            if (cue.end < segment.startSec - 0.25 || cue.start > segment.startSec + segment.durationSec + 0.25 ||
                cue.start < -0.5 || cue.end > discovery.duration + 0.5) throw new Error("Subtitle timestamps do not match the video");
          }
          return cues;
        };
        for (let i = 0; i < index.segments.length; i += 4) {
          const group = await Promise.allSettled(index.segments.slice(i, i + 4).map(load));
          for (const result of group) {
            if (result.status === "rejected") throw result.reason;
            for (const cue of result.value) {
              const key = JSON.stringify([cue.start.toFixed(3), cue.end.toFixed(3), cue.text]);
              if (!unique.has(key)) unique.set(key, { ...cue, id: `hls-caption-${unique.size}` });
            }
          }
        }
        const cues = normalizeCues([...unique.values()]);
        if (cues.length && !deadline.aborted) {
          return { kind: "captions", media: { ...media, sourceLanguage: selected.language || media.sourceLanguage },
            async readCues() { return cues; } };
        }
      } catch (error) { if (signal.aborted) throw error; }
    }
  }
  if (signal.aborted) throw signal.reason;
  return undefined;
}

/** Follow the player's master playlist and its selected/default audio rendition. */
async function hlsSegments(manifest: { text: string; url: string }, discovery: VideoDiscovery,
  signal: AbortSignal, read: MediaReader): Promise<MediaSegment[]> {
  const root = parseHlsPlaylist(manifest.text, manifest.url);
  const validate = (playlist: HlsPlaylist): MediaSegment[] => {
    if (playlist.encrypted) throw new Error("Encrypted HLS media is not supported");
    if (!playlist.finite || !durationMatches(playlist.durationSec, discovery.duration))
      throw new Error("HLS playlist is not a complete matching VOD timeline");
    if (!playlist.segments.length) throw new Error("HLS playlist has no segments");
    return playlist.segments;
  };
  if (root.encrypted) throw new Error("Encrypted HLS media is not supported");
  if (!root.variants.length) return validate(root);
  const variants = [...root.variants].sort((a, b) => a.bandwidth - b.bandwidth);
  const urls = variants.map(variant => {
    const tracks = root.audio.filter(track => track.group === variant.audioGroup);
    const language = discovery.audioLanguage?.toLowerCase().split("-")[0];
    const selected = tracks.find(track => language && track.language?.toLowerCase().split("-")[0] === language)
      ?? tracks.find(track => track.default) ?? tracks[0];
    return selected?.url || variant.url;
  });
  let failure: unknown;
  for (const url of new Set(urls)) {
    try {
      const child = await readManifest(url, signal, read);
      return validate(parseHlsPlaylist(child.text, child.url));
    } catch (error) { if (signal.aborted) throw error; failure = error; }
  }
  throw failure ?? new Error("No usable HLS rendition");
}

function children(node: Element, name: string): Element[] {
  return Array.from(node.children).filter(child => child.localName === name);
}

/** Static, clear DASH with a single period and audio SegmentTemplate. */
function dashSegments(text: string, url: string, discovery: VideoDiscovery): MediaSegment[] {
  const mpd = new DOMParser().parseFromString(text, "application/xml").documentElement;
  if (mpd.localName !== "MPD" || mpd.getAttribute("type") === "dynamic" ||
      mpd.getElementsByTagNameNS("*", "ContentProtection").length)
    throw new Error("Only clear static DASH presentations are supported");
  const periods = children(mpd, "Period");
  if (periods.length !== 1 || !/^PT0(?:\.0+)?S$/.test(periods[0]!.getAttribute("start") ?? "PT0S"))
    throw new Error("DASH multi-period timelines are not supported");
  const period = periods[0]!;
  const adaptations = children(period, "AdaptationSet").filter(set =>
    (set.getAttribute("contentType") || set.getAttribute("mimeType") || "").startsWith("audio") ||
    children(set, "Representation").some(rep => rep.getAttribute("mimeType")?.startsWith("audio/")));
  const language = discovery.audioLanguage?.split("-")[0];
  const adaptation = adaptations.find(set => language && set.getAttribute("lang")?.startsWith(language)) ??
    adaptations.find(set => children(set, "Role").some(role => role.getAttribute("value") === "main")) ?? adaptations[0];
  if (!adaptation) throw new Error("DASH has no accessible audio representation");
  const rep = children(adaptation, "Representation").sort((a, b) =>
    Number(a.getAttribute("bandwidth")) - Number(b.getAttribute("bandwidth")))[0];
  if (!rep) throw new Error("DASH audio representation is missing");
  let base = url;
  const nodes = [mpd, period, adaptation, rep];
  for (const node of nodes) {
    const localBase = children(node, "BaseURL")[0]?.textContent?.trim();
    if (localBase) base = new URL(localBase, base).href;
  }
  const templates = nodes.flatMap(node => children(node, "SegmentTemplate"));
  const attr = (name: string) => [...templates].reverse().find(t => t.hasAttribute(name))?.getAttribute(name);
  const timeline = [...templates].reverse().map(t => children(t, "SegmentTimeline")[0]).find(Boolean);
  const scale = Number(attr("timescale") ?? 1);
  const offset = Number(attr("presentationTimeOffset") ?? 0);
  const mediaTemplate = attr("media"), initialize = attr("initialization");
  let number = Number(attr("startNumber") ?? 1);
  if (!mediaTemplate || !initialize || !(scale > 0) || !Number.isFinite(offset) || !Number.isSafeInteger(number))
    throw new Error("Unsupported DASH segment index");
  const expand = (template: string, time: number) => new URL(template.replace(/\$\$/g, "\u0000")
    .replace(/\$(RepresentationID|Bandwidth|Number|Time)(?:%0(\d+)d)?\$/g, (_, key: string, width: string) => {
      const value = key === "RepresentationID" ? rep.getAttribute("id") : key === "Bandwidth" ?
        rep.getAttribute("bandwidth") : key === "Time" ? String(time) : String(number);
      if (value === null) throw new Error("Incomplete DASH template");
      return value.padStart(Math.min(20, Number(width) || 0), "0");
    }).replace(/\u0000/g, "$"), base).href;
  const container = (rep.getAttribute("mimeType") || adaptation.getAttribute("mimeType"))?.includes("webm") ? "webm" : "mp4";
  const init = { url: expand(initialize, offset) };
  const segments: MediaSegment[] = [];
  let cursor = offset;
  let segmentCount = 0;
  const add = (time: number, ticks: number) => {
    const startSec = (time - offset) / scale;
    if (!(ticks > 0) || startSec < -0.001 || ++segmentCount > 20000) throw new Error("Invalid DASH timeline");
    if (startSec < discovery.duration) {
      segments.push({ url: expand(mediaTemplate, time), startSec: Math.max(0, startSec),
        durationSec: Math.min(ticks / scale, discovery.duration - startSec), init, container });
    }
    number++;
  };
  if (timeline) {
    const entries = children(timeline, "S");
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      cursor = Number(entry.getAttribute("t") ?? cursor);
      const ticks = Number(entry.getAttribute("d"));
      if (!(ticks > 0) || !Number.isFinite(cursor)) throw new Error("Invalid DASH timeline entry");
      let repeat = Number(entry.getAttribute("r") ?? 0);
      if (repeat < 0) repeat = Math.ceil((Number(entries[i + 1]?.getAttribute("t") ?? (offset + discovery.duration * scale)) - cursor) / ticks) - 1;
      if (!Number.isSafeInteger(repeat) || repeat < 0 || repeat > 20000) throw new Error("Invalid DASH repeat count");
      for (let j = 0; j <= repeat; j++) { add(cursor, ticks); cursor += ticks; }
    }
  } else {
    const ticks = Number(attr("duration"));
    if (!(ticks > 0)) throw new Error("DASH segment duration is missing");
    for (; cursor < offset + discovery.duration * scale; cursor += ticks) add(cursor, ticks);
  }
  if (!segments.length || !durationMatches((cursor - offset) / scale, discovery.duration) && timeline)
    throw new Error("DASH timeline does not match the player duration");
  return segments;
}

export async function openSegmentedSource(discovery: VideoDiscovery, media: Media & { durationSec: number },
  signal: AbortSignal, onProtocol: (protocol: string) => void, pageFetch?: PageMediaFetcher): Promise<VodAudioSource> {
  try {
    const health = await fetch("http://127.0.0.1:20129/health", { signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]) });
    if (!health.ok || !(await health.json()).segmentDecode) throw new Error("Segment decoder unavailable");
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error("Start the v0.4 media bridge (npm run media:bridge)");
  }
  let failure: unknown;
  let viaPlayer = false;
  const read = mediaReader(pageFetch ? async (resource, limit, sig) => {
    const result = await pageFetch(resource, limit, sig);
    viaPlayer = true;
    return result;
  } : undefined);
  for (const url of discovery.manifestUrls ?? []) {
    try {
      viaPlayer = false;
      const manifest = await readManifest(url, signal, read);
      const hls = manifest.text.trimStart().startsWith("#EXTM3U");
      const segments = hls ? await hlsSegments(manifest, discovery, signal, read) : dashSegments(manifest.text, manifest.url, discovery);
      // Browser duration includes small codec/container tails that can differ
      // from rounded EXTINF or DASH duration values. Reconcile only the final
      // boundary, preserving all intermediate media timestamps.
      const last = segments.at(-1)!;
      const tailDifference = media.durationSec - (last.startSec + last.durationSec);
      if (Math.abs(tailDifference) > 0.35 || last.durationSec + tailDifference <= 0)
        throw new Error("The final media boundary differs from the player timeline");
      last.durationSec += tailDifference;
      const initCache = new Map<string, Uint8Array>();
      const source = createSegmentedVodSource(media, segments, async (segment, sig) => {
        const { data } = await read(segment, sig);
        let body = data;
        if (segment.init) {
          const key = JSON.stringify(segment.init);
          let init = initCache.get(key);
          if (!init) {
            init = (await read(segment.init, sig, manifestLimit)).data;
            if (initCache.size >= 8) initCache.delete(initCache.keys().next().value!);
            initCache.set(key, init);
          }
          body = new Uint8Array(init.length + data.length);
          body.set(init); body.set(data, init.length);
        }
        const response = await fetch("http://127.0.0.1:20129/decode-segment", { method: "POST",
          headers: { "Content-Type": "application/octet-stream", "X-TransVideo-Extension": "1",
            "X-TransVideo-Format": segment.container, "X-TransVideo-Duration": String(segment.durationSec) },
          body: body.slice().buffer, signal: AbortSignal.any([sig, AbortSignal.timeout(20000)]) });
        if (!response.ok) throw new Error("Media bridge could not decode the selected audio segment");
        const pcm = await response.arrayBuffer();
        if (!pcm.byteLength || pcm.byteLength % 4) throw new Error("Invalid decoded media segment");
        return new Float32Array(pcm);
      });
      // Validate the current interval before releasing the player or accepting a stale manifest.
      const start = Math.min(Math.max(0, discovery.position), Math.max(0, media.durationSec - 0.1));
      await source.read(start, Math.min(media.durationSec, start + 0.15), signal);
      onProtocol(`${hls ? "HLS VOD" : "DASH VOD"}${viaPlayer ? " via player" : ""}`);
      return source;
    } catch (error) { if (signal.aborted) throw error; failure = error; }
  }
  throw failure ?? new Error("No accessible matching media manifest");
}
