import type { Media, VodAudioSource } from "./types.js";
import { checkAbort } from "./util.js";

export interface MediaByteRange { offset: number; length: number }
export interface MediaResource { url: string; range?: MediaByteRange }
export type SegmentContainer = "mpegts" | "mp4" | "aac" | "mp3" | "webm";
export interface MediaSegment extends MediaResource {
  startSec: number;
  durationSec: number;
  container: SegmentContainer;
  init?: MediaResource;
  discontinuity?: boolean;
  gap?: boolean;
}

export interface HlsVariant {
  url: string;
  bandwidth: number;
  audioGroup?: string;
  subtitleGroup?: string;
}
export interface HlsRendition {
  url: string;
  group: string;
  language?: string;
  name?: string;
  default: boolean;
}
export interface HlsPlaylist {
  variants: HlsVariant[];
  audio: HlsRendition[];
  subtitles?: HlsRendition[];
  segments: MediaSegment[];
  durationSec: number;
  finite: boolean;
  encrypted: boolean;
  discontinuities: number;
}

function httpUrl(value: string, base: string): string {
  const url = new URL(value, base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("Unsupported media resource URL");
  return url.href;
}

function attributes(line: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const field of line.matchAll(/(?:^|,)([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
    result[field[1]!] = field[2]!.replace(/^"|"$/g, "");
  }
  return result;
}

function byteRange(value: string, previousEnd?: number): MediaByteRange {
  const [length, specifiedOffset] = value.split("@");
  const range = { length: Number(length), offset: specifiedOffset === undefined ? previousEnd : Number(specifiedOffset) };
  if (!Number.isSafeInteger(range.length) || range.length <= 0 || !Number.isSafeInteger(range.offset) || range.offset! < 0)
    throw new Error("Invalid or unanchored media byte range");
  return { length: range.length, offset: range.offset! };
}

function containerFor(url: string, init?: MediaResource): SegmentContainer {
  const path = new URL(url).pathname.toLowerCase();
  if (init || /\.(?:m4s|mp4|m4a|cmfa|cmfv)$/.test(path)) return "mp4";
  if (path.endsWith(".aac")) return "aac";
  if (path.endsWith(".mp3")) return "mp3";
  if (path.endsWith(".webm")) return "webm";
  return "mpegts";
}

/** Parse clear HLS master/media playlists; times are cumulative presentation
 * durations, including discontinuities. No credentials or decryption is performed.
 */
export function parseHlsPlaylist(text: string, url: string): HlsPlaylist {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines[0] !== "#EXTM3U") throw new Error("Invalid HLS playlist");
  const result: HlsPlaylist = { variants: [], audio: [], segments: [], durationSec: 0,
    finite: false, encrypted: false, discontinuities: 0 };
  let pendingVariant: Record<string, string> | undefined;
  let pendingDuration: number | undefined;
  let pendingRange: string | undefined;
  let previousResource: MediaResource | undefined;
  let init: MediaResource | undefined;
  let discontinuity = false;
  let gap = false;
  for (const line of lines.slice(1)) {
    if (line.startsWith("#EXT-X-STREAM-INF:")) pendingVariant = attributes(line.slice(18));
    else if (line.startsWith("#EXT-X-MEDIA:")) {
      const a = attributes(line.slice(13));
      if ((a.TYPE === "AUDIO" || a.TYPE === "SUBTITLES") && a.URI) {
        let renditionUrl: string;
        try { renditionUrl = httpUrl(a.URI, url); }
        catch (error) { if (a.TYPE === "SUBTITLES") continue; throw error; }
        const rendition = { url: renditionUrl, group: a["GROUP-ID"] || "", language: a.LANGUAGE,
          name: a.NAME, default: a.DEFAULT === "YES" };
        if (a.TYPE === "AUDIO") result.audio.push(rendition);
        else (result.subtitles ??= []).push(rendition);
      }
    } else if (line.startsWith("#EXTINF:")) {
      pendingDuration = Number(line.slice(8).split(",")[0]);
      if (!Number.isFinite(pendingDuration) || pendingDuration <= 0) throw new Error("Invalid HLS segment duration");
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) pendingRange = line.slice(17);
    else if (line.startsWith("#EXT-X-MAP:")) {
      const a = attributes(line.slice(11));
      if (!a.URI) throw new Error("HLS initialization URI is missing");
      const mapUrl = httpUrl(a.URI, url);
      const previousEnd = init?.url === mapUrl && init.range ? init.range.offset + init.range.length : undefined;
      init = { url: mapUrl, ...(a.BYTERANGE ? { range: byteRange(a.BYTERANGE, previousEnd) } : {}) };
    } else if (line === "#EXT-X-DISCONTINUITY") {
      discontinuity = true;
      result.discontinuities++;
    } else if (line === "#EXT-X-GAP") gap = true;
    else if (line.startsWith("#EXT-X-KEY:") || line.startsWith("#EXT-X-SESSION-KEY:")) {
      const method = attributes(line.slice(line.indexOf(":") + 1)).METHOD;
      if (method && method !== "NONE") result.encrypted = true;
    } else if (line === "#EXT-X-ENDLIST") result.finite = true;
    else if (!line.startsWith("#")) {
      const resourceUrl = httpUrl(line, url);
      if (pendingVariant) {
        result.variants.push({ url: resourceUrl, bandwidth: Number(pendingVariant.BANDWIDTH) || 0,
          audioGroup: pendingVariant.AUDIO, ...(pendingVariant.SUBTITLES ? { subtitleGroup: pendingVariant.SUBTITLES } : {}) });
        pendingVariant = undefined;
      } else if (pendingDuration !== undefined) {
        const previousEnd = previousResource?.url === resourceUrl && previousResource.range
          ? previousResource.range.offset + previousResource.range.length : undefined;
        const range = pendingRange ? byteRange(pendingRange, previousEnd) : undefined;
        const resource = { url: resourceUrl, range };
        result.segments.push({ ...resource, startSec: result.durationSec, durationSec: pendingDuration,
          container: containerFor(resourceUrl, init), init, discontinuity, gap });
        result.durationSec += pendingDuration;
        previousResource = resource;
        pendingDuration = undefined;
        pendingRange = undefined;
        discontinuity = gap = false;
      }
    }
  }
  return result;
}

const SAMPLE_RATE = 16000;

/** A finite, indexed source. Decode only the segments intersecting each requested
 * interval, anchor PCM to the manifest's presentation timeline, and retain a
 * bounded segment cache for adjacent windows and seeks.
 */
export function createSegmentedVodSource(media: Media & { durationSec: number }, segments: readonly MediaSegment[],
  decode: (segment: MediaSegment, signal: AbortSignal) => Promise<Float32Array>,
  options: { toleranceSec?: number; cacheSegments?: number; concurrency?: number } = {}): VodAudioSource {
  const tolerance = options.toleranceSec ?? 0.35;
  const limit = options.cacheSegments ?? 64;
  const concurrency = options.concurrency ?? 3;
  if (!segments.length || !Number.isInteger(limit) || limit < 1 || !Number.isInteger(concurrency) || concurrency < 1)
    throw new Error("Invalid segmented media source");
  const cache = new Map<number, Float32Array>();
  const inFlight = new Map<number, { signal: AbortSignal; task: Promise<Float32Array> }>();
  async function get(index: number, signal: AbortSignal): Promise<Float32Array> {
    checkAbort(signal);
    const cached = cache.get(index);
    if (cached) {
      cache.delete(index);
      cache.set(index, cached);
      return cached;
    }
    const active = inFlight.get(index);
    if (active && active.signal === signal) return active.task;
    const segment = segments[index]!;
    if (segment.gap) throw new Error("Required media segment is unavailable");
    const expected = Math.round((segment.startSec + segment.durationSec) * SAMPLE_RATE) - Math.round(segment.startSec * SAMPLE_RATE);
    const task = decode(segment, signal).then(samples => {
      checkAbort(signal);
      if (!samples.length || Math.abs(samples.length - expected) > Math.round(SAMPLE_RATE * tolerance))
        throw new Error("Decoded segment duration differs from the presentation timeline");
      const aligned = new Float32Array(expected);
      aligned.set(samples.subarray(0, expected));
      cache.set(index, aligned);
      while (cache.size > limit) cache.delete(cache.keys().next().value!);
      return aligned;
    }).finally(() => {
      if (inFlight.get(index)?.task === task) inFlight.delete(index);
    });
    inFlight.set(index, { signal, task });
    return task;
  }
  return {
    kind: "vod-audio", media,
    async read(startSec, endSec, signal) {
      checkAbort(signal);
      if (!(startSec >= 0 && endSec > startSec && endSec <= media.durationSec + 0.05))
        throw new Error("Invalid audio interval");
      const first = Math.round(startSec * SAMPLE_RATE), end = Math.round(endSec * SAMPLE_RATE);
      const samples = new Float32Array(end - first);
      const indexes = segments.flatMap((segment, index) =>
        segment.startSec < endSec && segment.startSec + segment.durationSec > startSec ? [index] : []);
      let covered = first;
      for (let offset = 0; offset < indexes.length; offset += concurrency) {
        const batch = indexes.slice(offset, offset + concurrency);
        const decoded = await Promise.all(batch.map(index => get(index, signal)));
        for (let i = 0; i < batch.length; i++) {
          const segment = segments[batch[i]!]!;
          const pcm = decoded[i]!;
          const segmentStart = Math.round(segment.startSec * SAMPLE_RATE);
          const from = Math.max(first, segmentStart), to = Math.min(end, segmentStart + pcm.length);
          if (from > covered + 1) throw new Error("Missing audio coverage in the media timeline");
          const copyFrom = Math.max(from, covered);
          if (copyFrom < to) {
            samples.set(pcm.subarray(copyFrom - segmentStart, to - segmentStart), copyFrom - first);
            covered = to;
          }
        }
      }
      if (covered < end - 1) throw new Error("Incomplete audio coverage in the media timeline");
      return { samples, sampleRate: SAMPLE_RATE, startSec };
    }
  };
}
