import type { AudioEncoder, PcmAudio } from "./types.js";
import { checkAbort, clamp } from "./util.js";

export function validatePcm(audio: PcmAudio): void {
  if (!Number.isFinite(audio.sampleRate) || audio.sampleRate < 1 || audio.sampleRate > 384000 ||
      !Number.isFinite(audio.startSec) || audio.startSec < 0) {
    throw new Error("Invalid PCM metadata");
  }
}

export function duration(audio: PcmAudio): number {
  return audio.samples.length / audio.sampleRate;
}

export function resample(audio: PcmAudio, sampleRate = 16000): PcmAudio {
  validatePcm(audio);
  if (!Number.isInteger(sampleRate) || sampleRate < 1) throw new Error("Invalid output sample rate");
  if (audio.sampleRate === sampleRate) return audio;
  const ratio = audio.sampleRate / sampleRate;
  const samples = new Float32Array(Math.round(audio.samples.length / ratio));
  for (let i = 0; i < samples.length; i++) {
    const offset = i * ratio;
    const left = Math.floor(offset);
    if (ratio <= 1) {
      const a = audio.samples[left] ?? 0;
      const b = audio.samples[left + 1] ?? a;
      samples[i] = a + (b - a) * (offset - left);
    } else {
      // Integrate source samples over each output interval, reducing aliasing.
      let sum = 0;
      let weight = 0;
      const end = Math.min(audio.samples.length, offset + ratio);
      for (let j = left; j < end; j++) {
        const w = Math.min(end, j + 1) - Math.max(offset, j);
        sum += (audio.samples[j] ?? 0) * w;
        weight += w;
      }
      samples[i] = weight ? sum / weight : 0;
    }
  }
  return { samples, sampleRate, startSec: audio.startSec };
}

export function slicePcm(audio: PcmAudio, startSec: number, endSec: number): PcmAudio {
  const first = clamp(Math.round((startSec - audio.startSec) * audio.sampleRate), 0, audio.samples.length);
  const last = clamp(Math.round((endSec - audio.startSec) * audio.sampleRate), first, audio.samples.length);
  return { samples: audio.samples.slice(first, last), sampleRate: audio.sampleRate,
    startSec: audio.startSec + first / audio.sampleRate };
}

export function rms(samples: Float32Array): number {
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / Math.max(samples.length, 1));
}

function tag(view: DataView, offset: number, value: string): void {
  for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
}

function readTag(view: DataView, offset: number): string {
  return String.fromCharCode(...Array.from({ length: 4 }, (_, i) => view.getUint8(offset + i)));
}

export function encodeWav(audio: PcmAudio): Uint8Array {
  validatePcm(audio);
  const bytes = new Uint8Array(44 + audio.samples.length * 2);
  const view = new DataView(bytes.buffer);
  tag(view, 0, "RIFF"); view.setUint32(4, bytes.length - 8, true);
  tag(view, 8, "WAVE"); tag(view, 12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, audio.sampleRate, true); view.setUint32(28, audio.sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  tag(view, 36, "data"); view.setUint32(40, audio.samples.length * 2, true);
  for (let i = 0; i < audio.samples.length; i++) {
    const n = clamp(audio.samples[i] ?? 0, -1, 1);
    view.setInt16(44 + i * 2, Math.round(n * (n < 0 ? 32768 : 32767)), true);
  }
  return bytes;
}

export function decodeWav(bytes: Uint8Array): PcmAudio {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 44 || readTag(view, 0) !== "RIFF" || readTag(view, 8) !== "WAVE") {
    throw new Error("Expected a RIFF WAVE file");
  }
  let format = 0, channels = 0, rate = 0, bits = 0, blockAlign = 0;
  let dataOffset = -1, dataSize = 0;
  for (let offset = 12; offset + 8 <= view.byteLength;) {
    const type = readTag(view, offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (type === "fmt " && size >= 16 && start + 16 <= view.byteLength) {
      format = view.getUint16(start, true);
      channels = view.getUint16(start + 2, true);
      rate = view.getUint32(start + 4, true);
      blockAlign = view.getUint16(start + 12, true);
      bits = view.getUint16(start + 14, true);
      // WAVE_FORMAT_EXTENSIBLE stores the sub-format's PCM/float tag in the GUID.
      if (format === 0xfffe && size >= 40 && start + 40 <= view.byteLength)
        format = view.getUint16(start + 24, true);
    } else if (type === "data") {
      dataOffset = start;
      dataSize = Math.min(size, view.byteLength - start);
    }
    offset = start + size + (size % 2);
  }
  if (!channels || !rate || dataOffset < 0 || blockAlign !== channels * bits / 8 ||
      !((format === 1 && [8, 16, 24, 32].includes(bits)) || (format === 3 && bits === 32))) {
    throw new Error("Unsupported or invalid WAVE encoding");
  }
  const samples = new Float32Array(Math.floor(dataSize / blockAlign));
  for (let i = 0; i < samples.length; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      const pos = dataOffset + i * blockAlign + c * bits / 8;
      if (format === 3) sum += view.getFloat32(pos, true);
      else if (bits === 8) sum += (view.getUint8(pos) - 128) / 128;
      else if (bits === 16) sum += view.getInt16(pos, true) / 32768;
      else if (bits === 24) {
        const n = view.getUint8(pos) | (view.getUint8(pos + 1) << 8) | (view.getInt8(pos + 2) << 16);
        sum += n / 8388608;
      } else sum += view.getInt32(pos, true) / 2147483648;
    }
    samples[i] = clamp(sum / channels, -1, 1);
  }
  const audio = { samples, sampleRate: rate, startSec: 0 };
  validatePcm(audio);
  return audio;
}

/** MPEG Layer III frame timing, including variable bitrate streams and ID3v2 tags. */
export function mp3Duration(bytes: Uint8Array): number {
  let offset = 0;
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    offset = 10 + ((bytes[6]! & 0x7f) << 21) + ((bytes[7]! & 0x7f) << 14) +
      ((bytes[8]! & 0x7f) << 7) + (bytes[9]! & 0x7f);
    if ((bytes[5]! & 0x10) !== 0) offset += 10;
  }
  const ratesV1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const ratesV2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  let seconds = 0;
  while (offset + 4 <= bytes.length) {
    const b = bytes[offset + 1]!, c = bytes[offset + 2]!;
    const version = (b >> 3) & 3;
    const layer = (b >> 1) & 3;
    const rateIndex = (c >> 4) & 15;
    const sampleIndex = (c >> 2) & 3;
    if (bytes[offset] !== 0xff || (b & 0xe0) !== 0xe0 || version === 1 || layer !== 1 ||
        rateIndex < 1 || rateIndex > 14 || sampleIndex === 3) {
      offset++;
      continue;
    }
    const sampleRate = [44100, 48000, 32000][sampleIndex]! / (version === 3 ? 1 : version === 2 ? 2 : 4);
    const bitrate = (version === 3 ? ratesV1 : ratesV2)[rateIndex]!;
    const frameBytes = Math.floor((version === 3 ? 144000 : 72000) * bitrate / sampleRate) + ((c >> 1) & 1);
    if (offset + frameBytes > bytes.length) break;
    seconds += (version === 3 ? 1152 : 576) / sampleRate;
    offset += frameBytes;
  }
  if (!(seconds > 0)) throw new Error("No valid MP3 audio frames");
  return seconds;
}

export const wavEncoder: AudioEncoder = {
  async encode(audio, signal) {
    checkAbort(signal);
    return { bytes: encodeWav(audio), mimeType: "audio/wav", extension: "wav" };
  }
};

export interface OffsetSpan {
  compactStart: number;
  compactEnd: number;
  sourceStart: number;
}

export interface CompactedAudio {
  audio: PcmAudio;
  offsets: OffsetSpan[];
}

/** Retain speech-energy regions with padding, preserving a mapping back to the original clock. */
export function compactSilence(input: PcmAudio, threshold = 0.008, paddingSec = 0.18): CompactedAudio {
  const frame = Math.max(1, Math.round(input.sampleRate * 0.03));
  const pad = Math.round(input.sampleRate * paddingSec);
  const spans: { first: number; last: number }[] = [];
  for (let i = 0; i < input.samples.length; i += frame) {
    if (rms(input.samples.subarray(i, i + frame)) < threshold) continue;
    const first = Math.max(0, i - pad);
    const last = Math.min(input.samples.length, i + frame + pad);
    const previous = spans.at(-1);
    if (previous && previous.last >= first) previous.last = Math.max(previous.last, last);
    else spans.push({ first, last });
  }
  const size = spans.reduce((n, span) => n + span.last - span.first, 0);
  const samples = new Float32Array(size);
  const offsets: OffsetSpan[] = [];
  let written = 0;
  for (const span of spans) {
    samples.set(input.samples.subarray(span.first, span.last), written);
    offsets.push({
      compactStart: written / input.sampleRate,
      compactEnd: (written + span.last - span.first) / input.sampleRate,
      sourceStart: input.startSec + span.first / input.sampleRate
    });
    written += span.last - span.first;
  }
  return { audio: { samples, sampleRate: input.sampleRate, startSec: 0 }, offsets };
}

export function restoreTimestamp(time: number, spans: OffsetSpan[], edge: "start" | "end" = "start"): number {
  if (!spans.length) throw new Error("Empty audio offset map");
  const position = Math.max(0, time);
  const span = spans.find(s => edge === "end" ? position <= s.compactEnd : position < s.compactEnd)
    ?? spans.at(-1)!;
  return span.sourceStart + clamp(position - span.compactStart, 0, span.compactEnd - span.compactStart);
}

export interface VadOptions {
  minSpeechSec?: number;
  maxChunkSec?: number;
  pauseSec?: number;
  preRollSec?: number;
  overlapSec?: number;
  minimumRms?: number;
}

/** Streaming energy VAD with speech-band weighting, adaptive noise floor and pre-roll. */
export class LiveVad {
  private preRoll: PcmAudio[] = [];
  private frames: PcmAudio[] = [];
  private speechSec = 0;
  private silenceSec = 0;
  private noiseFloor = 0.004;
  private hpX = 0;
  private hpY = 0;
  private lpY = 0;
  private lastEnd?: number;
  private readonly opts: Required<VadOptions>;
  constructor(options: VadOptions = {}) {
    this.opts = { minSpeechSec: 0.25, maxChunkSec: 8, pauseSec: 0.45, preRollSec: 0.3,
      overlapSec: 0.2, minimumRms: 0.008, ...options };
    if (this.opts.maxChunkSec <= this.opts.overlapSec || this.opts.minSpeechSec < 0 ||
        this.opts.pauseSec <= 0 || this.opts.preRollSec < 0) throw new Error("Invalid VAD configuration");
  }
  push(input: PcmAudio): PcmAudio[] {
    const pcm = resample(input);
    const output: PcmAudio[] = [];
    if (this.lastEnd !== undefined && Math.abs(pcm.startSec - this.lastEnd) > 0.1) {
      output.push(...this.flush());
      this.preRoll = [];
      this.hpX = this.hpY = this.lpY = 0;
    }
    const frameSize = 320;
    for (let i = 0; i < pcm.samples.length; i += frameSize) {
      const frame: PcmAudio = { samples: pcm.samples.slice(i, i + frameSize), sampleRate: 16000,
        startSec: pcm.startSec + i / 16000 };
      let bandEnergy = 0;
      for (const x of frame.samples) {
        this.hpY = 0.91 * (this.hpY + x - this.hpX);
        this.hpX = x;
        this.lpY += 0.62 * (this.hpY - this.lpY);
        bandEnergy += this.lpY * this.lpY;
      }
      const energy = 0.75 * Math.sqrt(bandEnergy / Math.max(1, frame.samples.length)) + 0.25 * rms(frame.samples);
      const voiced = energy >= Math.max(this.opts.minimumRms, this.noiseFloor * 2.6);
      const sec = duration(frame);
      if (!voiced) this.noiseFloor = clamp(0.97 * this.noiseFloor + 0.03 * energy, 0.001, 0.06);
      if (!this.frames.length && !voiced) {
        this.preRoll.push(frame);
        while (this.preRoll.reduce((sum, f) => sum + duration(f), 0) > this.opts.preRollSec) this.preRoll.shift();
        continue;
      }
      if (!this.frames.length) {
        this.frames = this.preRoll;
        this.preRoll = [];
      }
      this.frames.push(frame);
      this.speechSec += voiced ? sec : 0;
      this.silenceSec = voiced ? 0 : this.silenceSec + sec;
      const elapsed = frame.startSec + sec - this.frames[0]!.startSec;
      if (elapsed >= this.opts.maxChunkSec) {
        const carry = this.frames.filter(f => f.startSec + duration(f) > frame.startSec + sec - this.opts.overlapSec);
        output.push(...this.flush());
        this.preRoll = carry;
      } else if (this.silenceSec >= this.opts.pauseSec) {
        output.push(...this.flush());
      }
    }
    this.lastEnd = pcm.startSec + duration(pcm);
    return output;
  }
  flush(): PcmAudio[] {
    const frames = this.frames;
    const speech = this.speechSec;
    this.frames = [];
    this.speechSec = this.silenceSec = 0;
    if (!frames.length || speech < this.opts.minSpeechSec) return [];
    const samples = new Float32Array(frames.reduce((sum, frame) => sum + frame.samples.length, 0));
    let written = 0;
    for (const frame of frames) {
      samples.set(frame.samples, written);
      written += frame.samples.length;
    }
    return [{ samples, sampleRate: 16000, startSec: frames[0]!.startSec }];
  }
}
