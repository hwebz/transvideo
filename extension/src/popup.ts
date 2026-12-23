import { NineRouterClient, TRANSLATION_STYLES } from "../../src/core/index.js";
import { CONFIG_KEY, KEY_KEY, RUN_KEY, SUMMARY_KEY, DEFAULT_CONFIG, emptyRun, emptySummary, normalizeConfig, reason,
  type DemoConfig, type Result, type RunState, type SummaryState } from "./shared.js";
import { MARKDOWN_PREVIEW_CSS, renderMarkdown } from "./markdown-preview.js";

const markdownStyle = document.createElement("style");
markdownStyle.textContent = MARKDOWN_PREVIEW_CSS;
document.head.append(markdownStyle);

function el<T extends HTMLElement = HTMLElement>(id: string): T { return document.getElementById(id)! as T; }
const action = el<HTMLButtonElement>("action");
const message = el("message");
const status = el("status");
let run = emptyRun();
let busy = false;
let summary = emptySummary();
let summaryBusy = false;
let summaryChecking = false;

function active(): boolean { return run.status === "running" || run.status === "starting" || run.status === "stopping"; }
function showMessage(text: string, error = false): void { message.textContent = text; message.classList.toggle("error", error); }
function ms(value?: number): string { return value === undefined ? "—" : `${(value / 1000).toFixed(2)}s`; }

function render(next: RunState): void {
  run = next;
  const labels: Record<RunState["status"], string> = { idle: "Ready", starting: "Loading", running: "Live", stopping: "Stopping", stopped: "Stopped", complete: "Complete", error: "Error" };
  if (run.status === "running" && run.sourceKind?.startsWith("vod-")) labels.running = run.buffering ? "Buffering" : "Synced";
  status.textContent = labels[run.status];
  status.classList.toggle("error", run.status === "error");
  action.textContent = active() ? "Stop translation" : "Start translation";
  action.classList.toggle("stop", active());
  action.disabled = busy || run.status === "starting" || run.status === "stopping";
  showMessage(run.message === "Ready" ? "Open a video in the active tab." : run.message, run.status === "error");
  el("stt").textContent = ms(run.sttMs);
  el("llm").textContent = ms(run.llmMs);
  el("tts").textContent = ms(run.ttsMs);
  el("tokens").textContent = run.inputTokens === undefined && run.outputTokens === undefined ? "—" :
    `${run.inputTokens ?? 0} in · ${run.outputTokens ?? 0} out`;
  const synchronized = run.sourceKind?.startsWith("vod-");
  el("lagMetric").textContent = synchronized ? run.dubbing ? "Voice offset" : "Ready ahead" : "Subtitle lag";
  el("lagMetric").title = synchronized ? run.dubbing ? "Most recent new voice start relative to source video timestamp" :
    "Continuously prepared content ahead of the video" : "From finalized audio chunk or caption cue to translated subtitle";
  el("lag").textContent = synchronized ? run.dubbing ? ms(run.voiceSourceOffsetsMs?.at(-1)) :
    `${(run.readyAheadSec ?? 0).toFixed(1)}s` : ms(run.latencyMs);
  el("counts").textContent = `${run.chunks} chunks · ${run.translatedCount} translated · ${run.dropped} dropped${run.dubbing ? ` · ${run.voicesStarted} voiced` : ""}`;
  el("bufferInfo").hidden = !run.sourceKind?.startsWith("vod-");
  el("sourceInfo").hidden = !run.playerType && run.frameId === undefined;
  el("sourceInfo").textContent = [run.playerType, run.mediaProtocol, run.playerHost, run.frameId === undefined ? "" :
    run.frameId ? "Embedded player" : "Page player"].filter(Boolean).join(" · ");
  el("prefetchInfo").hidden = !run.prefetchFailure;
  el("prefetchInfo").textContent = run.prefetchFailure ?? "";
  const warnings = [...new Set(run.warnings)].filter(warning => warning !== run.message).slice(-2);
  el("warningInfo").hidden = !warnings.length;
  el("warningInfo").textContent = warnings.join(" · ");
  el("bufferInfo").textContent = `${run.sourceKind === "vod-captions" ? "Caption track" : "Audio prefetch"} · ${run.buffering ? "Buffering" : "Ready ahead"} ${(run.readyAheadSec ?? 0).toFixed(1)}s${run.firstReadyMs === undefined ? "" : ` · Startup ${ms(run.firstReadyMs)}`}`;
  el("original").textContent = run.transcript;
  el("translation").textContent = run.translation;
  el("lastCue").hidden = !run.transcript && !run.translation;
  el<HTMLButtonElement>("export").disabled = !run.runId;
}

const fields = ["endpoint", "sttModel", "llmModel", "ttsModel", "voiceId", "sourceLanguage",
  "targetLanguage", "style", "contextBudget", "systemPrompt", "mode", "summaryScope", "summaryCaptionProvider", "summaryModel", "summaryPrompt"] as const;
function readConfig(): DemoConfig {
  const draft = { ...DEFAULT_CONFIG };
  for (const name of fields) (draft as unknown as Record<string, unknown>)[name] = el<HTMLInputElement>(name).value;
  draft.dubbing = el<HTMLInputElement>("dubbing").checked;
  draft.bilingual = el<HTMLInputElement>("bilingual").checked;
  draft.chunkSec = Number(el<HTMLSelectElement>("chunkSec").value);
  draft.vadPauseSec = Number(el<HTMLSelectElement>("vadPauseSec").value);
  return normalizeConfig(draft);
}
function fill(config: DemoConfig, apiKey: string): void {
  const styles = el<HTMLSelectElement>("style");
  styles.replaceChildren(...TRANSLATION_STYLES.map(preset => new Option(preset.label, preset.id)));
  for (const name of fields) el<HTMLInputElement>(name).value = config[name];
  el<HTMLInputElement>("apiKey").value = apiKey;
  el<HTMLInputElement>("dubbing").checked = config.dubbing;
  el<HTMLInputElement>("bilingual").checked = config.bilingual;
  el<HTMLSelectElement>("chunkSec").value = String(config.chunkSec);
  el<HTMLSelectElement>("vadPauseSec").value = String(config.vadPauseSec);
}
async function save(): Promise<DemoConfig> {
  const config = readConfig();
  await chrome.storage.local.set({ [CONFIG_KEY]: config });
  await chrome.storage.session.set({ [KEY_KEY]: el<HTMLInputElement>("apiKey").value.trim() });
  return config;
}

async function request<T>(op: string, payload: Record<string, unknown> = {}): Promise<T | undefined> {
  const response = await chrome.runtime.sendMessage({ target: "background", op, ...payload }) as Result<T>;
  if (!response?.ok) throw new Error(response && !response.ok ? response.error : "Extension background unavailable");
  return response.value;
}

function renderSummaryMessage(): void {
  const running = summary.status === "running";
  const progress = summary.progress;
  let detail = "";
  if (running && progress?.total) {
    if (progress.stage === "transcribing") detail = ` ${Math.round(100 * progress.done / progress.total)}%`;
    else if (progress.waiting) {
      const elapsed = Math.max(0, Math.floor((Date.now() - (summary.requestStartedAt ?? Date.now())) / 1000));
      detail = ` · Section ${Math.min(progress.done + 1, progress.total)}/${progress.total} · ${summary.partialText ? "streaming" : "waiting for LLM"} (${elapsed}s)${(progress.attempt ?? 1) > 1 ? ` · retry ${progress.attempt}` : ""}`;
    } else detail = ` · ${progress.done}/${progress.total} sections`;
  }
  el("summaryMessage").textContent = summary.message + detail + (running && summary.sourceDetail ? ` · ${summary.sourceDetail}` : "");
  el("summaryMessage").classList.toggle("error", summary.status === "error");
}

function renderSummary(next: SummaryState): void {
  summary = next;
  const running = summary.status === "running";
  const button = el<HTMLButtonElement>("summaryAction");
  button.textContent = running ? "Cancel summary" : "Summarize video";
  button.classList.toggle("stop", running);
  button.disabled = summaryBusy;
  const labels = { idle: "Ready", running: "Working", complete: "Ready to read", cancelled: "Cancelled", error: "Error" };
  el("summaryStatus").textContent = labels[summary.status];
  const progress = el<HTMLProgressElement>("summaryProgress");
  progress.hidden = !running;
  if (summary.progress && summary.progress.total > 0 && !(summary.progress.waiting && !summary.progress.done)) {
    progress.max = summary.progress.total;
    progress.value = summary.progress.done;
  } else progress.removeAttribute("value");
  renderSummaryMessage();
  const result = summary.result;
  const preview = summary.partialText;
  el("summaryResult").hidden = !result && !preview;
  el<HTMLButtonElement>("copySummary").disabled = !result;
  el<HTMLButtonElement>("downloadSummary").disabled = !result;
  const firstText = summary.firstTextAt !== undefined && summary.startedAt !== undefined ?
    ` · First text ${Math.max(0, (summary.firstTextAt - summary.startedAt) / 1000).toFixed(1)}s` : "";
  if (result) {
    const sourceNames = { captions: "Subtitle track", audio: "Audio / STT", captured: "Processed transcript" };
    const coverage = result.durationSec === undefined ? `${Math.round(result.coveredSec)}s of transcript intervals` :
      `${Math.round(result.coveredSec)}/${Math.round(result.durationSec)}s covered`;
    const usage = result.inputTokens === undefined && result.outputTokens === undefined ? "" :
      ` · ${result.inputTokens ?? 0} in / ${result.outputTokens ?? 0} out tokens`;
    el("summaryTitle").textContent = summary.title;
    const total = summary.startedAt !== undefined && summary.updatedAt !== undefined ? ` · Total ${Math.max(0, (summary.updatedAt - summary.startedAt) / 1000).toFixed(1)}s` : "";
    el("summaryMeta").textContent = `${summary.sourceDetail ?? sourceNames[result.source]} · ${result.complete ? "Full transcript" : "Partial transcript"} · ${coverage} · ${result.requests} LLM request(s)${usage}${firstText}${total}`;
    el("summaryWarnings").hidden = !result.warnings.length;
    el("summaryWarnings").textContent = result.warnings.join(" · ");
    renderMarkdown(el("summaryText"), result.text);
  } else if (preview) {
    el("summaryTitle").textContent = summary.title;
    el("summaryMeta").textContent = `${summary.sourceDetail ?? "Transcript"} · ${running ? "Receiving summary" : "Incomplete draft"}${firstText}`;
    el("summaryWarnings").hidden = true;
    renderMarkdown(el("summaryText"), preview);
  }
}

setInterval(() => {
  if (summary.status !== "running") return;
  renderSummaryMessage();
  if (summaryChecking || Date.now() - (summary.updatedAt ?? 0) < 75000) return;
  summaryChecking = true;
  void request<SummaryState>("summary-status").then(next => { if (next) renderSummary(next); }).catch(() => {}).finally(() => { summaryChecking = false; });
}, 1000);

el("summaryAction").addEventListener("click", async () => {
  if (summaryBusy) return;
  summaryBusy = true;
  el<HTMLButtonElement>("summaryAction").disabled = true;
  try {
    if (summary.status === "running") {
      const next = await request<SummaryState>("summary-cancel");
      if (next) renderSummary(next);
    } else {
      await save();
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error("Select the video tab first");
      const next = await request<SummaryState>("summary-start", { tabId: tab.id });
      if (next) {
        const latest = (await chrome.storage.session.get(SUMMARY_KEY))[SUMMARY_KEY] as SummaryState | undefined;
        renderSummary(latest?.id === next.id ? latest : next);
      }
    }
  } catch (error) {
    el("summaryMessage").textContent = reason(error);
    el("summaryMessage").classList.add("error");
  } finally {
    summaryBusy = false;
    el<HTMLButtonElement>("summaryAction").disabled = false;
  }
});

el("copySummary").addEventListener("click", async () => {
  if (!summary.result) return;
  try {
    await navigator.clipboard.writeText(summary.result.text);
    el("summaryMessage").textContent = "Summary copied";
  } catch (error) { el("summaryMessage").textContent = reason(error); }
});

el("downloadSummary").addEventListener("click", () => {
  if (!summary.result) return;
  const result = summary.result;
  const markdown = `${summary.title ? `# ${summary.title}\n\n` : ""}${result.complete ? "Full transcript" : "Partial transcript"} · ${result.source}\n\n${result.text}\n\n${result.warnings.map(warning => `- ${warning}`).join("\n")}`;
  const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "video-summary.md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

action.addEventListener("click", async () => {
  if (busy) return;
  busy = true;
  action.disabled = true;
  try {
    if (active()) {
      const next = await request<RunState>("stop");
      if (next) render(next);
    } else {
      await save();
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error("Select the video tab first");
      const next = await request<RunState>("start", { tabId: tab.id });
      if (next) render(next);
    }
  } catch (error) {
    showMessage(reason(error), true);
  } finally {
    busy = false;
    action.disabled = run.status === "starting" || run.status === "stopping";
  }
});

el("save").addEventListener("click", async () => {
  try { await save(); showMessage(active() ? "Saved for the next session." : "Settings saved"); }
  catch (error) { showMessage(reason(error), true); }
});

el("grantSites").addEventListener("click", async () => {
  try {
    const granted = await chrome.permissions.request({ origins: ["https://*/*", "http://*/*"] });
    showMessage(granted ? "Media-site access granted. Start translation when the video is loaded." : "Additional media-site access declined.");
    if (granted) el<HTMLButtonElement>("grantSites").hidden = true;
  } catch (error) { showMessage(reason(error), true); }
});

el("voiceId").addEventListener("change", async () => {
  try {
    const config = await save();
    if (active()) await request("voice", { voiceId: config.voiceId });
    showMessage(active() ? "Voice selection updated." : "Voice saved.");
  } catch (error) { showMessage(reason(error), true); }
});

el("refreshVoices").addEventListener("click", async () => {
  const button = el<HTMLButtonElement>("refreshVoices");
  button.disabled = true;
  try {
    const config = await save();
    const client = new NineRouterClient({ baseUrl: config.endpoint, apiKey: el<HTMLInputElement>("apiKey").value.trim() || undefined,
      ttsModel: config.ttsModel });
    const voices = await client.listVoices({ language: config.targetLanguage });
    el<HTMLDataListElement>("voices").replaceChildren(new Option("Configured default", "default"),
      ...voices.map(voice => new Option(voice.label, voice.id)));
    showMessage(`${voices.length} voice/model choices loaded. Choose an ID in the voice field.`);
    el<HTMLInputElement>("voiceId").focus();
  } catch (error) { showMessage(reason(error), true); }
  finally { button.disabled = false; }
});

el("export").addEventListener("click", () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(run, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `transvideo-live-${run.runId ?? "report"}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes[RUN_KEY]?.newValue) render(changes[RUN_KEY].newValue as RunState);
  if (area === "session" && changes[SUMMARY_KEY]?.newValue) renderSummary(changes[SUMMARY_KEY].newValue as SummaryState);
});

void (async () => {
  try {
    const local = await chrome.storage.local.get(CONFIG_KEY);
    const session = await chrome.storage.session.get([KEY_KEY, RUN_KEY, SUMMARY_KEY]);
    fill(normalizeConfig(local[CONFIG_KEY]), String(session[KEY_KEY] ?? ""));
    el<HTMLButtonElement>("grantSites").hidden = await chrome.permissions.contains({ origins: ["https://*/*", "http://*/*"] });
    render((session[RUN_KEY] as RunState | undefined) ?? emptyRun());
    renderSummary((session[SUMMARY_KEY] as SummaryState | undefined) ?? emptySummary());
    if (summary.status !== "idle") el<HTMLDetailsElement>("summaryPanel").open = true;
  } catch (error) { fill(DEFAULT_CONFIG, ""); showMessage(reason(error), true); }
})();
