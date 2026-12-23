import { duration, slicePcm, validatePcm } from "./audio.js";
import { normalizeCues, parseCaptions } from "./captions.js";
import type { MediaRequest, MediaSource, SourceAdapter, VodAudioSource } from "./types.js";
import { checkAbort, errorMessage, isAbort } from "./util.js";

export const captionAdapter: SourceAdapter = {
  id: "caption-track", priority: 10,
  supports: request => request.captions !== undefined,
  async open(request) {
    const cues = parseCaptions(request.captions, request.captionFormat);
    if (!cues.length) return undefined;
    const seconds = cues.reduce((max, cue) => Math.max(max, cue.end), request.media.durationSec ?? 0);
    return { kind: "captions", media: { ...request.media, durationSec: seconds },
      async readCues(signal) { checkAbort(signal); return cues; } };
  }
};

export const pcmAdapter: SourceAdapter = {
  id: "pcm-prefetch", priority: 30,
  supports: request => Boolean(request.audio) && !request.live,
  async open(request) {
    const audio = request.audio!;
    validatePcm(audio);
    if (audio.startSec !== 0) throw new Error("VOD PCM must start at zero");
    return { kind: "vod-audio", media: { ...request.media, durationSec: duration(audio) },
      async read(start, end, signal) { checkAbort(signal); return slicePcm(audio, start, end); } };
  }
};

export const platformSourceAdapter: SourceAdapter = {
  id: "platform-source", priority: 20,
  supports: request => Boolean(request.source),
  async open(request) { return request.source; }
};

export class SourceRegistry {
  private readonly adapters: SourceAdapter[];
  constructor(adapters: SourceAdapter[] = [captionAdapter, platformSourceAdapter, pcmAdapter]) {
    this.adapters = [...adapters].sort((a, b) => a.priority - b.priority);
  }
  register(adapter: SourceAdapter): void {
    const existing = this.adapters.findIndex(candidate => candidate.id === adapter.id);
    if (existing !== -1) this.adapters.splice(existing, 1);
    this.adapters.push(adapter);
    this.adapters.sort((a, b) => a.priority - b.priority);
  }
  async resolve(request: MediaRequest, signal: AbortSignal): Promise<{ adapter: string; source: MediaSource }> {
    const errors: string[] = [];
    const requests = [request, ...new Set(request.candidateUris ?? [])].map(candidate =>
      typeof candidate === "string" ? { media: { ...request.media, uri: candidate }, live: request.live } : candidate);
    const candidates = requests.flatMap(candidate => this.adapters.map(adapter => ({ adapter, request: candidate })));
    const openNext = async (sig: AbortSignal, onlyVod = false): Promise<{ adapter: string; source: MediaSource } | undefined> => {
      while (candidates.length) {
        checkAbort(sig);
        const entry = candidates.shift()!;
        const { adapter, request: candidate } = entry;
        try {
          if (!adapter.supports(candidate)) continue;
          let source = await adapter.open(candidate, sig);
          checkAbort(sig);
          if (!source || (onlyVod && source.kind !== "vod-audio")) continue;
          if (!source.media.id) throw new Error("Media requires a stable ID");
          if ((source.kind === "captions" || source.kind === "vod-audio") &&
              (!Number.isFinite(source.media.durationSec) || source.media.durationSec <= 0)) {
            throw new Error("VOD source requires a positive finite duration");
          }
          if (source.kind === "captions") {
            const cues = normalizeCues(await source.readCues(sig));
            if (!cues.length) continue;
            source = { ...source, async readCues(s) { checkAbort(s); return cues; } };
          }
          return { adapter: adapter.id, source };
        } catch (error) {
          if (isAbort(error) || sig.aborted) {
            candidates.unshift(entry);
            throw error;
          }
          errors.push(`${adapter.id}: ${errorMessage(error)}`);
        }
      }
    };
    const chosen = await openNext(signal);
    if (!chosen) throw new Error(`No usable media source${errors.length ? ` (${errors.join("; ")})` : ""}`);
    if (chosen.source.kind !== "vod-audio") return chosen;
    const media = chosen.source.media;
    let current: VodAudioSource = chosen.source;
    // Keep unused media candidates lazy; on a CDN/read failure switch to a compatible
    // source of the same video and continue from the exact requested timestamp.
    const source: VodAudioSource = {
      kind: "vod-audio", media,
      async read(start, end, sig) {
        let failure: unknown;
        for (;;) {
          checkAbort(sig);
          try {
            const audio = await current.read(start, end, sig);
            validatePcm(audio);
            if (!audio.samples.length || Math.abs(audio.startSec - start) > 0.25 ||
                audio.startSec + duration(audio) < end - 0.5) throw new Error("Source returned an incomplete audio interval");
            checkAbort(sig);
            return audio;
          } catch (error) {
            if (isAbort(error) || sig.aborted) throw error;
            failure = error;
          }
          for (;;) {
            const next = await openNext(sig, true);
            if (!next) throw failure;
            const alternative = next.source as VodAudioSource;
            if (alternative.media.id === media.id &&
                Math.abs(alternative.media.durationSec - media.durationSec) <= Math.max(1.5, media.durationSec * 0.02)) {
              current = alternative;
              break;
            }
          }
        }
      }
    };
    return { adapter: chosen.adapter, source };
  }
}
