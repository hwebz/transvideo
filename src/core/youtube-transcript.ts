import { normalizeCues } from "./captions.js";
import type { Cue } from "./types.js";
import { checkAbort, errorMessage } from "./util.js";

export interface YouTubeTranscript {
  videoId: string;
  title?: string;
  language?: string;
  provider: "FreeTranscriptAPI" | "TranscribeYouTube";
  cues: Cue[];
}

/** Resolve only public YouTube video IDs, discarding playback offsets and tracking parameters. */
export function youtubeVideoId(value: string): string | undefined {
  if (/^[\w-]{11}$/.test(value)) return value;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return;
    const host = url.hostname.toLowerCase();
    const id = host === "youtu.be" ? url.pathname.split("/")[1] :
      ["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "www.youtube-nocookie.com"].includes(host) ?
        url.pathname === "/watch" ? url.searchParams.get("v") : /^\/(?:shorts|embed)\//.test(url.pathname) ? url.pathname.split("/")[2] : undefined : undefined;
    return typeof id === "string" && /^[\w-]{11}$/.test(id) ? id : undefined;
  } catch { return undefined; }
}

/** Keyless, caption-only services. The caller can fall back to its local media adapter. */
export async function fetchYouTubeTranscript(value: string, language = "auto", signal = new AbortController().signal,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<YouTubeTranscript> {
  const videoId = youtubeVideoId(value);
  if (!videoId) throw new Error("Invalid public YouTube video ID");
  const request = options.fetch ?? globalThis.fetch.bind(globalThis);
  const preferred = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(language) ? language : "en";
  const providers = [
    { name: "FreeTranscriptAPI" as const, url: `https://api.freetranscriptapi.com/v1/transcript?${new URLSearchParams({ video_url: videoId, lang: preferred })}`,
      init: {} },
    { name: "TranscribeYouTube" as const, url: "https://transcribeyoutube.com/api/transcript",
      init: { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${videoId}`, lang: preferred }) } }
  ];
  const failures: string[] = [];
  for (const provider of providers) {
    checkAbort(signal);
    try {
      const response = await request(provider.url, { ...provider.init, credentials: "omit", redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? 3500)]) });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`); }
      if (Number(response.headers.get("content-length")) > 8 * 1024 * 1024) { await response.body?.cancel(); throw new Error("Transcript too large"); }
      const body = await response.text();
      if (body.length > 8 * 1024 * 1024) throw new Error("Transcript too large");
      const data = JSON.parse(body) as { ok?: boolean; videoId?: string; title?: string; language?: string; selectedLang?: string;
        transcript?: { text?: string; start?: number; duration?: number; dur?: number }[] };
      if (data.ok === false || (data.videoId && data.videoId !== videoId) || !Array.isArray(data.transcript) || !data.transcript.length)
        throw new Error("No usable full caption track");
      const cues = normalizeCues(data.transcript.map((row, index) => {
        const start = Number(row.start), end = start + Number(row.duration ?? row.dur);
        if (typeof row.text !== "string" || !Number.isFinite(start) || start < 0 || !Number.isFinite(end) || end <= start)
          throw new Error("Invalid timed caption response");
        return { id: `youtube-${videoId}-${index}`, start, end, text: row.text };
      }));
      if (!cues.length) throw new Error("Caption response has no text");
      checkAbort(signal);
      return { videoId, title: typeof data.title === "string" ? data.title : undefined,
        language: typeof (data.selectedLang ?? data.language) === "string" ? data.selectedLang ?? data.language : undefined, provider: provider.name, cues };
    } catch (error) {
      checkAbort(signal);
      failures.push(`${provider.name}: ${errorMessage(error)}`);
    }
  }
  throw new Error(failures.join("; "));
}
