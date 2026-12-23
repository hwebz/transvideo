import type { Cue, MediaRequest, TranslatedCue } from "./types.js";

export function cleanText(value: unknown): string {
  return String(value ?? "").replace(/<br\s*\/?\s*>/gi, " ").replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (entity, code: string) => {
      const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
      if (!code.startsWith("#")) return named[code.toLowerCase()] ?? entity;
      const n = code.startsWith("#x") || code.startsWith("#X")
        ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
      return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : entity;
    }).replace(/\s+/g, " ").trim();
}

function timestamp(text: string): number {
  const pieces = text.replace(",", ".").split(":").map(Number);
  return pieces.every(Number.isFinite) ? pieces.reduce((sum, part) => sum * 60 + part, 0) : NaN;
}

export function normalizeCues(input: readonly Cue[]): Cue[] {
  const result: Cue[] = [];
  for (const cue of input) {
    const text = cleanText(cue.text);
    if (!Number.isFinite(cue.start) || !Number.isFinite(cue.end) || cue.end <= cue.start ||
        cue.end <= 0 || !text) continue;
    const start = Math.max(0, cue.start);
    result.push({ id: cue.id || `cue-${start.toFixed(3)}-${result.length}`, start, end: cue.end,
      text, ...(cue.speaker ? { speaker: cleanText(cue.speaker) } : {}) });
  }
  result.sort((a, b) => a.start - b.start || a.end - b.end);
  const ids = new Set<string>();
  return result.map((cue, i) => {
    let id = cue.id;
    while (ids.has(id)) id = `${id}-${i}`;
    ids.add(id);
    return { ...cue, id };
  });
}

export function parseSrtVtt(input: string): Cue[] {
  const lines = input.replace(/^\uFEFF/, "").replace(/\r/g, "").split("\n");
  const cues: Cue[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(line)) {
      while (i + 1 < lines.length && lines[i + 1]!.trim()) i++;
      continue;
    }
    const match = line.match(/^\s*([\d:.,]+)\s*-->\s*([\d:.,]+)/);
    if (!match) continue;
    const text: string[] = [];
    while (i + 1 < lines.length && lines[i + 1]!.trim() && !lines[i + 1]!.includes("-->")) text.push(lines[++i]!);
    cues.push({ id: `caption-${cues.length}`, start: timestamp(match[1]!), end: timestamp(match[2]!), text: text.join(" ") });
  }
  return normalizeCues(cues);
}

type JsonRecord = Record<string, unknown>;
function object(value: unknown): JsonRecord {
  return value !== null && typeof value === "object" ? value as JsonRecord : {};
}
function array(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function json(input: unknown): JsonRecord {
  return object(typeof input === "string" ? JSON.parse(input) : input);
}

export function parseCaptions(input: unknown, format?: MediaRequest["captionFormat"]): Cue[] {
  if (format === "cues" || Array.isArray(input)) {
    if (!Array.isArray(input)) throw new Error("Expected a cue array");
    return normalizeCues(input as Cue[]);
  }
  if (format === "srt" || format === "vtt" || (!format && typeof input === "string" && input.includes("-->"))) {
    return parseSrtVtt(String(input));
  }
  if (format === "youtube-xml" || (!format && typeof input === "string" && /<transcript\b/.test(input))) {
    const cues: Cue[] = [];
    for (const match of String(input).matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi)) {
      const start = Number(match[1]!.match(/\bstart=["']([^"']+)["']/)?.[1]);
      const duration = Number(match[1]!.match(/\bdur=["']([^"']+)["']/)?.[1]);
      cues.push({ id: `yt-${cues.length}`, start, end: start + duration, text: match[2]! });
    }
    return normalizeCues(cues);
  }
  const value = json(input);
  if (format === "youtube-json3" || Array.isArray(value.events)) {
    return normalizeCues(array(value.events).map((entry, i) => {
      const event = object(entry);
      const start = Number(event.tStartMs) / 1000;
      return { id: `yt-${i}`, start, end: start + Number(event.dDurationMs) / 1000,
        text: array(event.segs).map(seg => String(object(seg).utf8 ?? "")).join("") };
    }));
  }
  const body = value.body ?? object(object(value.data).subtitle).body;
  if (format === "bilibili-json" || Array.isArray(body)) {
    return normalizeCues(array(body).map((entry, i) => {
      const row = object(entry);
      return { id: `bili-${i}`, start: Number(row.from), end: Number(row.to), text: String(row.content ?? "") };
    }));
  }
  throw new Error("Unsupported caption format");
}

/** YouTube generated captions may keep old lines visible while future words arrive.
 * Word offsets describe speech time more accurately than those overlapping display ranges.
 */
export function parseTimedYouTubeCaptions(input: unknown): Cue[] {
  const events = array(json(input).events).map(object);
  if (!events.some(event => array(event.segs).some(seg => Number.isFinite(object(seg).tOffsetMs))))
    return parseCaptions(input, "youtube-json3");
  const words: { start: number; end: number; text: string }[] = [];
  for (const event of events) {
    const start = Number(event.tStartMs) / 1000;
    const end = start + Number(event.dDurationMs) / 1000;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const segments = array(event.segs).map(object).filter(seg => String(seg.utf8 ?? "").trim());
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const at = start + (Number(seg.tOffsetMs) || 0) / 1000;
      const next = segments[i + 1];
      const nextAt = next ? start + (Number(next.tOffsetMs) || 0) / 1000 : end;
      words.push({ start: at, end: Math.max(at + 0.08, Math.min(nextAt, end, at + 0.8)), text: String(seg.utf8) });
    }
  }
  words.sort((a, b) => a.start - b.start);
  const result: Cue[] = [];
  let text = "", start = 0, end = 0;
  const flush = () => {
    if (text.trim()) result.push({ id: `yt-speech-${result.length}`, start, end: Math.max(start + 0.1, end), text });
    text = "";
  };
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const next = words[i + 1];
    if (text && (word.start - end > 0.65 || word.start - start >= 6.5 ||
      text.length + word.text.length > 125 || /[.!?。！？…]["')\]]?\s*$/u.test(text))) flush();
    if (!text) start = word.start;
    if (text && !/^\s|^[,.;:!?。，、！？)]/u.test(word.text) && !/\s$/u.test(text)) text += " ";
    text += word.text;
    end = Math.max(word.start + 0.08, Math.min(word.end, next?.start ?? word.end));
  }
  flush();
  return normalizeCues(result);
}

function adjacentSpeech(previous: Cue, next: Cue): boolean {
  return previous.speaker === next.speaker && next.start - previous.end <= 0.85 &&
    previous.end - next.start <= 0.4 && !/^\s*(?:[\[（(♪♫]|[-–—]\s)/u.test(next.text) &&
    !/^\s*[\[（(♪♫]/u.test(previous.text);
}

/** True when adjacent timed fragments probably belong to the same spoken thought. */
export function continuesDialogue(previous: Cue, next: Cue): boolean {
  if (!adjacentSpeech(previous, next)) return false;
  const end = previous.text.trim();
  const beginning = next.text.trim();
  // Text-only STT often inserts a period at a fragment boundary even when
  // the following fragment clearly continues the sentence.
  const continuation = /^\p{Ll}/u.test(beginning);
  if (/[!?。！？]["')\]]?$/u.test(end)) return false;
  if (/(?:\.{3}|…)$/u.test(end)) return continuation;
  return !/\.["')\]]?$/u.test(end) || continuation;
}

/** Merge closely connected same-speaker fragments, preserving their original
 * timeline. Caption sentences stay separate; continuous ASR anchors may be joined.
 */
export function groupDialogueCues(cues: readonly Cue[], maxDuration = 12, maxCharacters = 220,
  continuousAudio = false): Cue[] {
  const result: Cue[] = [];
  for (const cue of normalizeCues(cues)) {
    const previous = result.at(-1);
    // Text-only ASR anchors can manufacture sentence-ending punctuation at a
    // continuous speech boundary. Submit nearby anchors together unless a
    // speaker change, real pause, question or discourse transition suggests a break.
    const closeAudio = previous && continuousAudio && adjacentSpeech(previous, cue) &&
      cue.start - previous.end <= 0.3 && !/[!?。！？]["')\]]?$/u.test(previous.text) &&
      !/^(?:so|now|well|anyway|okay|all right|however|meanwhile|next|right|vậy|thế nên)\b/i.test(cue.text);
    if (previous && (continuesDialogue(previous, cue) || closeAudio) &&
        Math.max(previous.end, cue.end) - previous.start <= maxDuration &&
        previous.text.length + cue.text.length + 1 <= maxCharacters) {
      const tail = /^\p{Ll}/u.test(cue.text) ? previous.text.replace(/(?<!\.)\.$/u, "") : previous.text;
      const left = tail.trimEnd();
      const eastAsian = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(left) &&
        /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(cue.text);
      previous.text = left + (/^[,.;:!?。，、！？)]/u.test(cue.text) || eastAsian ? "" : " ") + cue.text;
      previous.end = Math.max(previous.end, cue.end);
    } else result.push({ ...cue });
  }
  return result;
}

function comparisonText(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** Drop repeated overlapping phrases from adjacent ASR windows while preserving distinct dialogue. */
export function mergeCues<T extends Cue>(existing: readonly T[], incoming: readonly T[]): T[] {
  const merged = [...existing];
  const byId = new Map<string, number>();
  const byText = new Map<string, number[]>();
  const indexCue = (cue: T, index: number) => {
    byId.set(cue.id, index);
    const text = comparisonText(cue.text);
    const indices = byText.get(text) ?? [];
    indices.push(index);
    byText.set(text, indices);
  };
  merged.forEach(indexCue);
  for (const cue of incoming) {
    const equivalent = byId.get(cue.id) ?? byText.get(comparisonText(cue.text))?.find(index => {
      const previous = merged[index]!;
      return Math.min(previous.end, cue.end) - Math.max(previous.start, cue.start) > 0.02;
    });
    if (equivalent === undefined) {
      indexCue(cue, merged.length);
      merged.push(cue);
    }
    else {
      const previous = merged[equivalent]!;
      // Retain the original ID used by a previously committed TTS clip.
      merged[equivalent] = { ...previous, start: Math.min(previous.start, cue.start), end: Math.max(previous.end, cue.end) };
    }
  }
  return merged.sort((a, b) => a.start - b.start || a.end - b.end);
}

function vttTime(time: number): string {
  const ms = Math.round(Math.max(0, time) * 1000);
  const hour = Math.floor(ms / 3600000);
  const min = Math.floor(ms / 60000) % 60;
  const sec = Math.floor(ms / 1000) % 60;
  return `${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
}

export function exportVtt(cues: readonly (Cue | TranslatedCue)[], bilingual = false): string {
  const blocks = cues.map(cue => {
    const translated = "translated" in cue ? cue.translated : cue.text;
    const text = bilingual && translated !== cue.text ? `${cue.text}\n${translated}` : translated;
    const safe = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return `${vttTime(cue.start)} --> ${vttTime(cue.end)}\n${safe}`;
  });
  return `WEBVTT\n\n${blocks.join("\n\n")}\n`;
}

export interface DisplayCue { start: number; end: number; lines: string[] }

/** Portable approximate layout. Frontends can substitute their exact font measurement. */
export function layoutSubtitle(cue: Cue | TranslatedCue, maxCharacters = 40, maxLines = 2): DisplayCue[] {
  if (!Number.isInteger(maxCharacters) || !Number.isInteger(maxLines) || maxCharacters < 1 || maxLines < 1) {
    throw new Error("Invalid subtitle layout");
  }
  const text = "translated" in cue ? cue.translated : cue.text;
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    const whole = line ? line + " " + word : word;
    if (Array.from(whole).length <= maxCharacters) { line = whole; continue; }
    if (line) { lines.push(line); line = ""; }
    const characters = Array.from(word);
    while (characters.length > maxCharacters) lines.push(characters.splice(0, maxCharacters).join(""));
    line = characters.join("");
  }
  if (line) lines.push(line);
  const groups: string[][] = [];
  const pageCount = Math.ceil(lines.length / maxLines);
  let lineIndex = 0;
  for (let page = 0; page < pageCount; page++) {
    const count = Math.ceil((lines.length - lineIndex) / (pageCount - page));
    groups.push(lines.slice(lineIndex, lineIndex + count));
    lineIndex += count;
  }
  const counts = groups.map(group => Math.max(1, Array.from(group.join(" ")).length));
  const total = counts.reduce((sum, count) => sum + count, 0);
  let time = cue.start;
  return groups.map((group, i) => {
    const end = i === groups.length - 1 ? cue.end : time + (cue.end - cue.start) * counts[i]! / total;
    const result = { start: time, end, lines: group };
    time = end;
    return result;
  });
}

export interface CaptionUpdate { text: string; timeSec: number; speaker?: string; final?: boolean }

/** Assemble interim DOM captions into finalized cues, keyed by speaker. */
export class LiveCaptionAssembler {
  private readonly pending = new Map<string, { text: string; start: number; changed: number; speaker?: string }>();
  private readonly last = new Map<string, string>();
  private seq = 0;
  constructor(private readonly stableSec = 0.65) {
    if (!Number.isFinite(stableSec) || stableSec < 0) throw new Error("Invalid caption stability interval");
  }
  push(update: CaptionUpdate): Cue[] {
    const normalized = cleanText(update.text);
    const speaker = update.speaker ?? "";
    if (!Number.isFinite(update.timeSec) || update.timeSec < 0) return [];
    const result = this.flush(update.timeSec);
    const previous = this.pending.get(speaker);
    if (!normalized) return result;
    if (this.last.get(speaker) === normalized && !previous) return result;
    if (previous && previous.text !== normalized && !normalized.startsWith(previous.text)) {
      result.push(this.commit(speaker, previous, update.timeSec));
    }
    const current = this.pending.get(speaker);
    const next = { text: normalized, start: current?.start ?? update.timeSec,
      changed: current?.text === normalized ? current.changed : update.timeSec, speaker: update.speaker };
    this.pending.set(speaker, next);
    if (update.final) result.push(this.commit(speaker, next, update.timeSec));
    return result;
  }
  flush(timeSec: number, force = false): Cue[] {
    const result: Cue[] = [];
    for (const [speaker, pending] of this.pending) {
      if (force || timeSec - pending.changed >= this.stableSec) result.push(this.commit(speaker, pending, timeSec));
    }
    return result;
  }
  private commit(key: string, value: { text: string; start: number; speaker?: string }, end: number): Cue {
    this.pending.delete(key);
    this.last.set(key, value.text);
    return { id: `live-caption-${this.seq++}`, text: value.text, start: value.start,
      end: Math.max(end, value.start + 0.1), speaker: value.speaker };
  }
}
