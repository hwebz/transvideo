import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { abortError, checkAbort, decodeWav, duration, encodeWav, slicePcm,
  type AudioEncoder, type LiveAudioSource, type Media, type MediaRequest, type PcmAudio, type SourceAdapter } from "../core/index.js";

function inputPath(value: string): string {
  if (/^https?:\/\//i.test(value)) {
    const url = new URL(value);
    if (url.username || url.password) throw new Error("Media URLs must not contain credentials");
    return url.href;
  }
  if (value.startsWith("file:")) return fileURLToPath(value);
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) throw new Error("Unsupported media protocol");
  return resolve(value);
}

function inputArgs(input: string): string[] {
  return /^https?:\/\//i.test(input)
    ? ["-protocol_whitelist", "http,https,tcp,tls,crypto,httpproxy", "-rw_timeout", "15000000"] : [];
}

function diagnostics(stderr: string): string {
  return stderr.replace(/https?:\/\/[^\s'"]+/gi, url => {
    try { const parsed = new URL(url); return parsed.origin + parsed.pathname; }
    catch { return "[media URL]"; }
  }).trim();
}

async function run(command: string, args: string[], signal: AbortSignal, maxBytes: number,
  stdin?: Uint8Array): Promise<Buffer> {
  checkAbort(signal);
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, args, { stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true });
    let size = 0;
    const chunks: Buffer[] = [];
    let stderr = "";
    let error: Error | undefined;
    const onAbort = () => { error = abortError(); child.kill(); };
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", err => { error = err; });
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) { error = new Error("Media command exceeded output limit"); child.kill(); }
      else chunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
    child.on("close", code => {
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else if (code !== 0) reject(new Error(`${command} exited with code ${code}: ${diagnostics(stderr)}`));
      else resolveResult(Buffer.concat(chunks));
    });
    if (stdin) {
      child.stdin?.on("error", err => { if (!error) error = err; });
      child.stdin?.end(stdin);
    }
  });
}

function pcmFromS16(bytes: Uint8Array, startSec: number): PcmAudio {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = new Float32Array(Math.floor(bytes.byteLength / 2));
  for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
  return { samples, sampleRate: 16000, startSec };
}

export class WavFileAdapter implements SourceAdapter {
  readonly id = "wav-file";
  readonly priority = 35;
  supports(request: MediaRequest) {
    return !request.live && Boolean(request.media.uri && !/^https?:/i.test(request.media.uri) &&
      extname(request.media.uri).toLowerCase() === ".wav");
  }
  async open(request: MediaRequest, signal: AbortSignal) {
    const path = inputPath(request.media.uri!);
    if ((await stat(path)).size > 160 * 1024 * 1024) return undefined;
    const pcm = decodeWav(await readFile(path, { signal }));
    return { kind: "vod-audio" as const, media: { ...request.media, durationSec: duration(pcm) },
      async read(start: number, end: number, sig: AbortSignal) { checkAbort(sig); return slicePcm(pcm, start, end); } };
  }
}

export interface FfmpegOptions { ffmpeg?: string; ffprobe?: string; realtime?: boolean }

/** FFmpeg handles the container, HTTP seeking, HLS/DASH demuxing and resampling. */
export class FfmpegMediaAdapter implements SourceAdapter {
  readonly id = "ffmpeg-media";
  readonly priority = 40;
  private readonly ffmpeg: string;
  private readonly ffprobe: string;
  constructor(private readonly options: FfmpegOptions = {}) {
    this.ffmpeg = options.ffmpeg ?? "ffmpeg";
    this.ffprobe = options.ffprobe ?? "ffprobe";
  }
  supports(request: MediaRequest) { return Boolean(request.media.uri); }
  async open(request: MediaRequest, signal: AbortSignal) {
    const input = inputPath(request.media.uri!);
    if (request.live) return this.live(request.media, input);
    const probe = await run(this.ffprobe, ["-v", "error", ...inputArgs(input), "-show_entries", "format=duration:stream=codec_type,duration",
      "-of", "json", input], signal, 1024 * 1024);
    const metadata = JSON.parse(probe.toString()) as { format?: { duration?: string }; streams?: { codec_type: string; duration?: string }[] };
    if (!metadata.streams?.some(stream => stream.codec_type === "audio")) return undefined;
    const seconds = Number(metadata.format?.duration ?? metadata.streams.find(stream => stream.codec_type === "audio")?.duration ?? request.media.durationSec);
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    const ffmpeg = this.ffmpeg;
    return { kind: "vod-audio" as const, media: { ...request.media, durationSec: seconds },
      async read(start: number, end: number, sig: AbortSignal) {
        const length = end - start;
        const bytes = await run(ffmpeg, ["-nostdin", "-v", "error", ...inputArgs(input), "-ss", String(start), "-i", input,
          "-t", String(length), "-map", "0:a:0", "-vn", "-af", "apad", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"],
        sig, Math.ceil(length * 32000) + 64000);
        const pcm = pcmFromS16(bytes, start);
        // AAC seek/resample boundaries can differ by a few milliseconds across FFmpeg versions.
        // Keep the source timeline exact while leaving large read failures visible to the registry.
        const expected = Math.round(length * pcm.sampleRate);
        if (pcm.samples.length !== expected && Math.abs(pcm.samples.length - expected) <= pcm.sampleRate * 0.05) {
          const samples = new Float32Array(expected);
          samples.set(pcm.samples.subarray(0, expected));
          return { ...pcm, samples };
        }
        return pcm;
      } };
  }
  private live(media: Media, input: string): LiveAudioSource {
    const ffmpeg = this.ffmpeg;
    const realtime = this.options.realtime ?? true;
    return { kind: "live-audio", media,
      async *frames(signal) {
        checkAbort(signal);
        const child = spawn(ffmpeg, ["-nostdin", "-v", "error", ...inputArgs(input), ...(realtime ? ["-re"] : []), "-i", input,
          "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
        const closed = new Promise<{ code: number | null; error?: Error }>(resolveClose => {
          child.on("error", error => resolveClose({ code: null, error }));
          child.on("close", code => resolveClose({ code }));
        });
        const onAbort = () => child.kill();
        signal.addEventListener("abort", onAbort, { once: true });
        let remainder = Buffer.alloc(0);
        let position = 0;
        try {
          for await (const chunk of child.stdout) {
            checkAbort(signal);
            const available = Buffer.concat([remainder, chunk as Buffer]);
            let offset = 0;
            // 100 ms frames avoid unbounded buffering and preserve the source sample clock.
            while (available.length - offset >= 3200) {
              const frame = pcmFromS16(available.subarray(offset, offset + 3200), position);
              position += duration(frame);
              offset += 3200;
              yield frame;
            }
            remainder = available.subarray(offset);
          }
          const result = await closed;
          checkAbort(signal);
          if (result.error) throw result.error;
          if (result.code !== 0) throw new Error(`FFmpeg live capture failed: ${diagnostics(stderr)}`);
          if (remainder.length >= 2) yield pcmFromS16(remainder, position);
        } finally {
          signal.removeEventListener("abort", onAbort);
          if (child.exitCode === null) child.kill();
          await closed;
        }
      } };
  }
}

/** Optional compressed ASR upload. The core automatically falls back to WAV on encoder failure. */
export class FfmpegOpusEncoder implements AudioEncoder {
  constructor(private readonly ffmpeg = "ffmpeg") {}
  async encode(audio: PcmAudio, signal: AbortSignal) {
    if (duration(audio) < 8) return { bytes: encodeWav(audio), mimeType: "audio/wav", extension: "wav" };
    const bytes = await run(this.ffmpeg, ["-v", "error", "-i", "pipe:0", "-c:a", "libopus", "-b:a", "24k", "-f", "ogg", "pipe:1"],
      signal, Math.ceil(duration(audio) * 6000) + 65536, encodeWav(audio));
    return { bytes: new Uint8Array(bytes), mimeType: "audio/ogg", extension: "ogg" };
  }
}
