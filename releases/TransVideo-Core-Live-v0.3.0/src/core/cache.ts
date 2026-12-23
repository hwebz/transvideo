import { mergeCues } from "./captions.js";
import type { StoryProfile, TimeRange, TranslatedCue } from "./types.js";
import { mergeProfile } from "./coordinators.js";

export interface CachedWindow {
  range: TimeRange;
  cues: TranslatedCue[];
  profile?: StoryProfile;
}

export interface VideoCacheEntry {
  key: string;
  lastAccess: number;
  windows: CachedWindow[];
}

/** Implement using IndexedDB, SQLite, a filesystem, or a platform's storage bridge. */
export interface CacheStorage {
  read(key: string): Promise<VideoCacheEntry | undefined>;
  write(entry: VideoCacheEntry): Promise<void>;
  remove(key: string): Promise<void>;
  list(): Promise<VideoCacheEntry[]>;
}

export class MemoryCacheStorage implements CacheStorage {
  private readonly records = new Map<string, VideoCacheEntry>();
  async read(key: string) { return this.records.get(key); }
  async write(entry: VideoCacheEntry) { this.records.set(entry.key, entry); }
  async remove(key: string) { this.records.delete(key); }
  async list() { return [...this.records.values()]; }
}

export interface CacheLimits { maxEntries?: number; maxBytes?: number; maxAgeDays?: number }

/** Persist translated text and scanned ranges. Audio remains in bounded memory. */
export class VideoTextCache {
  private operations: Promise<unknown> = Promise.resolve();
  private readonly limits: Required<CacheLimits>;
  constructor(private readonly storage: CacheStorage, limits: CacheLimits = {}) {
    this.limits = { maxEntries: 40, maxBytes: 150 * 1024 * 1024, maxAgeDays: 14, ...limits };
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.operations.then(work, work);
    this.operations = result.catch(() => {});
    return result;
  }
  private expired(entry: VideoCacheEntry, now: number): boolean {
    return now - entry.lastAccess > this.limits.maxAgeDays * 86400000;
  }
  async get(key: string): Promise<VideoCacheEntry | undefined> {
    return this.serial(async () => {
      const entry = await this.storage.read(key);
      if (!entry) return undefined;
      if (this.expired(entry, Date.now())) {
        await this.storage.remove(key);
        return undefined;
      }
      const updated = { ...entry, lastAccess: Date.now() };
      await this.storage.write(updated);
      return updated;
    });
  }
  async putWindow(key: string, window: CachedWindow): Promise<void> {
    if (window.cues.some(cue => cue.quality !== "translated" || cue.styleApplied === false)) return;
    return this.serial(async () => {
      const existing = await this.storage.read(key);
      const windows = existing && !this.expired(existing, Date.now()) ? existing.windows : [];
      const remaining = windows.filter(old => old.range.start !== window.range.start || old.range.end !== window.range.end);
      await this.storage.write({ key, lastAccess: Date.now(), windows: [...remaining, window].sort((a, b) => a.range.start - b.range.start) });
      await this.evictInternal();
    });
  }
  async evict(): Promise<void> { return this.serial(() => this.evictInternal()); }
  private async evictInternal(): Promise<void> {
    const entries = (await this.storage.list()).sort((a, b) => b.lastAccess - a.lastAccess);
    let count = 0, bytes = 0;
    for (const entry of entries) {
      const size = new TextEncoder().encode(JSON.stringify(entry)).byteLength;
      if (this.expired(entry, Date.now()) || count >= this.limits.maxEntries || bytes + size > this.limits.maxBytes) {
        await this.storage.remove(entry.key);
      } else {
        count++;
        bytes += size;
      }
    }
  }
  async remove(key: string): Promise<void> { return this.serial(() => this.storage.remove(key)); }
  async clear(): Promise<void> {
    return this.serial(async () => {
      for (const entry of await this.storage.list()) await this.storage.remove(entry.key);
    });
  }
}

export function readCachedWindows(entry?: VideoCacheEntry): { cues: TranslatedCue[]; profile?: StoryProfile } {
  let cues: TranslatedCue[] = [];
  let profile: StoryProfile | undefined;
  for (const window of entry?.windows ?? []) {
    cues = mergeCues(cues, window.cues);
    profile = mergeProfile(profile, window.profile);
  }
  return { cues, profile };
}
