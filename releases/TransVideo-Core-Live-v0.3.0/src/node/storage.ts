import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CacheStorage, VideoCacheEntry } from "../core/index.js";

export class FileCacheStorage implements CacheStorage {
  constructor(private readonly directory: string) {}
  private path(key: string): string {
    return join(this.directory, `${createHash("sha256").update(key).digest("hex")}.json`);
  }
  private async readPath(path: string): Promise<VideoCacheEntry | undefined> {
    try {
      const value = JSON.parse(await readFile(path, "utf8")) as VideoCacheEntry;
      if (typeof value.key !== "string" || !Number.isFinite(value.lastAccess) || !Array.isArray(value.windows)) {
        throw new Error("Invalid cache record");
      }
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      if (error instanceof SyntaxError || (error instanceof Error && error.message === "Invalid cache record")) {
        await rm(path, { force: true });
        return undefined;
      }
      throw error;
    }
  }
  async read(key: string) { return this.readPath(this.path(key)); }
  async write(entry: VideoCacheEntry): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const path = this.path(entry.key);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(entry), { flag: "wx" });
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
  }
  async remove(key: string): Promise<void> { await rm(this.path(key), { force: true }); }
  async list(): Promise<VideoCacheEntry[]> {
    await mkdir(this.directory, { recursive: true });
    const names = await readdir(this.directory);
    const entries = await Promise.all(names.filter(name => /^[0-9a-f]{64}\.json$/.test(name))
      .map(name => this.readPath(join(this.directory, name))));
    return entries.filter((entry): entry is VideoCacheEntry => Boolean(entry));
  }
}
