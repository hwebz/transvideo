import type { AudioClip, Cue, TimeRange, TranslatedCue } from "./types.js";
import { clamp } from "./util.js";

export interface VodWindow extends TimeRange { id: number; readStart: number; readEnd: number }

export function planVodWindows(duration: number, mode: "fast" | "contextual",
  options: { vodOpeningSec?: number; vodWindowSec?: number; vodOverlapSec?: number } = {}): VodWindow[] {
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("Invalid video duration");
  if (mode === "contextual" && duration <= 180 && options.vodOpeningSec === undefined && options.vodWindowSec === undefined)
    return [{ id: 0, start: 0, end: duration, readStart: 0, readEnd: duration }];
  const windows: VodWindow[] = [];
  let start = 0;
  while (start < duration) {
    const step = (windows.length === 0 ? options.vodOpeningSec : undefined) ??
      options.vodWindowSec ?? (mode === "contextual" ? (windows.length === 0 ? 50 : 100) : 26);
    if (!Number.isFinite(step) || step <= 0) throw new Error("Invalid VOD window length");
    const overlap = options.vodOverlapSec ?? 1.5;
    if (!Number.isFinite(overlap) || overlap < 0) throw new Error("Invalid VOD overlap");
    const end = Math.min(duration, start + step);
    windows.push({ id: windows.length, start, end, readStart: Math.max(0, start - overlap), readEnd: Math.min(duration, end + overlap) });
    start = end;
  }
  return windows;
}

/** Move caption-window boundaries to the end of a spoken unit, keeping contiguous
 * coverage so a buffering pause is not deliberately placed inside that unit.
 */
export function alignCaptionWindows(windows: readonly VodWindow[], cues: readonly Cue[]): VodWindow[] {
  const result: VodWindow[] = [];
  let start = 0;
  const duration = windows.at(-1)?.end ?? 0;
  for (const window of windows) {
    if (window.end <= start) continue;
    let end = window.end;
    for (const cue of cues) {
      if (cue.start >= end) break;
      if (cue.end > end && cue.start < end) {
        if (cue.end - window.end > 4 && cue.start - start >= 8) { end = cue.start; break; }
        if (cue.end - window.end <= 12) end = Math.min(duration, cue.end);
      }
    }
    result.push({ id: result.length, start, end, readStart: start, readEnd: end });
    start = end;
  }
  return result;
}

export function coverageAt(ranges: readonly TimeRange[], time: number): number {
  let horizon = time;
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    if (range.start > horizon + 0.01) break;
    if (range.end > horizon) horizon = range.end;
  }
  return horizon;
}

export interface ScheduledClip { clip: AudioClip; start: number; end: number; rate: number }

/** Fit speech to adjacent timeline slots, allowing small shifts and bounded speed-up. */
export function scheduleDub(clips: readonly AudioClip[], maxRate = 2, maxShiftSec = 2): ScheduledClip[] {
  const ordered = [...clips].sort((a, b) => a.start - b.start);
  const scheduled: ScheduledClip[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const clip = ordered[i]!;
    const previousEnd = scheduled.at(-1)?.end ?? 0;
    const nextStart = ordered[i + 1]?.start ?? clip.end + maxShiftSec;
    const idealStart = Math.max(0, clip.start - Math.min(maxShiftSec, Math.max(0, clip.durationSec - (clip.end - clip.start)) / 2));
    const start = Math.max(previousEnd, idealStart);
    const available = Math.max(0.1, Math.min(clip.end + maxShiftSec, nextStart) - start);
    const rate = clamp(clip.durationSec / available, 1, Math.max(1, maxRate));
    const end = start + clip.durationSec / rate;
    scheduled.push({ clip, start, end, rate });
  }
  return scheduled;
}

export interface PlaybackSnapshot {
  cues: readonly TranslatedCue[];
  timeline: readonly ScheduledClip[];
  readyRanges: readonly TimeRange[];
  durationSec: number;
  dubbing: boolean;
}

export function activeCues(cues: readonly TranslatedCue[], time: number): TranslatedCue[] {
  return cues.filter(cue => cue.start <= time && cue.end > time);
}

export interface PlaybackState { timeSec: number; paused: boolean; seeking?: boolean; playbackRate?: number }

/** Platform implements user-pause-aware buffering, native audio playback, and volume ducking. */
export interface PlaybackPort {
  setBuffering(hold: boolean): void;
  setOriginalGain(gain: number): void;
  playAudio(clip: AudioClip, offsetSec: number, rate: number, signal: AbortSignal): Promise<void>;
}

export class PlaybackSynchronizer {
  private current?: { id: string; key: string; controller: AbortController };
  private lastTime?: number;
  private lastRate = 1;
  private spoken = new Map<string, string>();
  private holding = false;
  constructor(private readonly port: PlaybackPort, private readonly duckGain = 0.2,
    private readonly minimumBufferSec = 0.25) {}
  update(snapshot: PlaybackSnapshot, state: PlaybackState): void {
    const time = state.timeSec;
    const playbackRate = state.playbackRate && state.playbackRate > 0 ? state.playbackRate : 1;
    const jumped = state.seeking || this.lastRate !== playbackRate ||
      (this.lastTime !== undefined && (time < this.lastTime - 0.1 || time > this.lastTime + 2));
    this.lastTime = time;
    this.lastRate = playbackRate;
    if (jumped) {
      this.stopClip();
      this.spoken.clear();
    }
    const shouldHold = time < snapshot.durationSec - 0.05 &&
      coverageAt(snapshot.readyRanges, time) < Math.min(snapshot.durationSec, time + this.minimumBufferSec);
    if (shouldHold !== this.holding) {
      this.holding = shouldHold;
      this.port.setBuffering(shouldHold);
    }
    if (!snapshot.dubbing || state.paused || state.seeking || this.holding) {
      if (this.current) this.spoken.delete(this.current.id);
      this.stopClip();
      return;
    }
    // A cue that could not be translated must remain audible in the original
    // audio even if the preceding synthesized sentence runs slightly long.
    if (snapshot.cues.some(cue => cue.quality === "source" && cue.start <= time && cue.end > time)) {
      this.stopClip();
      return;
    }
    const next = snapshot.timeline.find(item => item.start <= time && item.end > time);
    const key = next ? JSON.stringify([next.clip.id, next.clip.provider, next.clip.voice]) : undefined;
    if (this.current?.key === key) return;
    this.stopClip();
    if (!next || !key || this.spoken.get(next.clip.id) === key) return;
    const current = { id: next.clip.id, key, controller: new AbortController() };
    this.current = current;
    this.spoken.set(current.id, current.key);
    this.port.setOriginalGain(this.duckGain);
    const offset = (time - next.start) * next.rate;
    void Promise.resolve().then(() => {
      if (current.controller.signal.aborted) return;
      return this.port.playAudio(next.clip, offset, next.rate * playbackRate, current.controller.signal);
    }).catch(() => {
      if (this.current === current) this.spoken.delete(current.id);
    }).finally(() => {
      if (this.current === current) {
        this.current = undefined;
        this.port.setOriginalGain(1);
      }
    });
  }
  private stopClip(): void {
    if (!this.current) return;
    this.current.controller.abort();
    this.current = undefined;
    this.port.setOriginalGain(1);
  }
  dispose(): void {
    this.stopClip();
    this.port.setBuffering(false);
    this.holding = false;
    this.spoken.clear();
  }
}

/** Arrival-ordered live thuyết minh, with bounded backlog and a separate audio output. */
export class LiveDubbingQueue {
  private pending: { clip: AudioClip; inserted: number }[] = [];
  private active?: AbortController;
  private running = false;
  private paused = false;
  constructor(private readonly port: Pick<PlaybackPort, "playAudio" | "setOriginalGain">,
    private readonly maxPending = 5, private readonly maxAgeMs = 10000, private readonly duckGain = 0.2,
    private readonly onDrop: (clip: AudioClip) => void = () => {}) {
    if (maxPending < 1 || maxAgeMs <= 0) throw new Error("Invalid live playback limits");
  }
  enqueue(clips: readonly AudioClip[]): void {
    this.pending.push(...clips.map(clip => ({ clip, inserted: Date.now() })));
    while (this.pending.length > this.maxPending) this.onDrop(this.pending.shift()!.clip);
    void this.drain();
  }
  pause(): void {
    this.paused = true;
    this.active?.abort();
    this.port.setOriginalGain(1);
  }
  resume(): void {
    this.paused = false;
    void this.drain();
  }
  clear(): void {
    this.pending = [];
    this.active?.abort();
    this.port.setOriginalGain(1);
  }
  private async drain(): Promise<void> {
    if (this.running || this.paused) return;
    this.running = true;
    try {
      while (this.pending.length && !this.paused) {
        const { clip, inserted } = this.pending.shift()!;
        if (Date.now() - inserted > this.maxAgeMs) {
          this.onDrop(clip);
          continue;
        }
        const controller = new AbortController();
        this.active = controller;
        this.port.setOriginalGain(this.duckGain);
        try { await this.port.playAudio(clip, 0, 1, controller.signal); }
        catch { if (!controller.signal.aborted) this.onDrop(clip); }
        finally {
          this.active = undefined;
          this.port.setOriginalGain(1);
        }
      }
    } finally { this.running = false; }
  }
}
