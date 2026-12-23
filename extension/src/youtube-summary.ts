import { youtubeVideoId } from "../../src/core/youtube-transcript.js";
import { emptySummary, reason, type Result, type SummaryState } from "./shared.js";
import { MARKDOWN_PREVIEW_CSS, renderMarkdown } from "./markdown-preview.js";

(() => {
  const context = globalThis as typeof globalThis & { __transVideoCoreYouTubeSummary?: boolean };
  if (context.__transVideoCoreYouTubeSummary) return;
  context.__transVideoCoreYouTubeSummary = true;

  const panelId = "transvideo-core-youtube-summary";
  // A reload may leave the previous extension context's DOM behind.
  document.getElementById(panelId)?.remove();
  let videoId: string | undefined;
  let lastUrl = "";
  let panel: HTMLDivElement | undefined;
  let root: ShadowRoot | undefined;
  let state = emptySummary();
  let busy = false;
  let actionError = "";
  let pageVersion = 0;
  let updateVersion = 0;
  let lastUpdate = 0;
  let fetching = false;
  let scheduled = false;

  function activeVideoId(): string | undefined {
    return location.pathname === "/watch" ? youtubeVideoId(location.href) : undefined;
  }

  function placement(): { parent: Element; before: Element | null } | undefined {
    const watch = document.querySelector("ytd-watch-flexy:not([hidden]), ytd-watch-grid:not([hidden]), ytm-watch");
    if (!watch) return;
    const below = watch.querySelector("#primary-inner #below, #below");
    if (below) return { parent: below, before: below.firstElementChild };
    // Different YouTube watch layouts may use a metadata element without #below.
    const metadata = watch.querySelector("ytd-watch-metadata, ytm-watch-metadata, #info");
    if (metadata?.parentElement) return { parent: metadata.parentElement, before: metadata };
    const primary = watch.querySelector("#primary-inner");
    const player = primary && [...primary.children].find(child => child.matches("#player, ytd-player") || child.querySelector("#movie_player"));
    if (primary && player) return { parent: primary, before: player.nextElementSibling };
  }

  function el<T extends HTMLElement = HTMLElement>(id: string): T {
    return root!.getElementById(id)! as T;
  }

  function createPanel(): void {
    panel = document.createElement("div");
    panel.id = panelId;
    root = panel.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>
        :host { display:block; margin:12px 0; min-width:0; color:var(--yt-spec-text-primary,#171717); }
        :host-context(html[dark]) { color:var(--yt-spec-text-primary,#f1f1f1); }
        * { box-sizing:border-box; }
        details { --md-muted:var(--yt-spec-text-secondary,#606060); --md-surface:var(--yt-spec-10-percent-layer,#8882);
          --md-line:var(--yt-spec-outline,#8885); --md-accent:var(--yt-spec-call-to-action,#065fd4);
          font:14px/1.5 Roboto,Arial,sans-serif; background:var(--yt-spec-raised-background,#f7f7f7);
          border:1px solid var(--md-line); border-radius:12px; overflow:hidden; margin-top: 20px; }
        :host-context(html[dark]) details { background:var(--yt-spec-raised-background,#202020); --md-muted:var(--yt-spec-text-secondary,#aaa); --md-accent:var(--yt-spec-call-to-action,#3ea6ff); }
        summary { list-style:none; display:flex; flex-direction:column; gap:4px; cursor:pointer; padding:8px 14px; min-height:48px; user-select:none; }
        summary::-webkit-details-marker { display:none; }
        summary:hover { background:var(--md-surface); }
        .header-main { display:flex; align-items:center; gap:8px; flex-wrap:wrap; width:100%; }
        .header-info { display:flex; align-items:center; gap:9px; flex:1 1 290px; min-width:0; }
        .heading { font-size:15px; font-weight:650; white-space:nowrap; flex:none; }
        .status { color:var(--md-muted); font-size:12px; white-space:nowrap; display:flex; align-items:center; gap:6px; flex:none; }
        .status[data-status="running"]::before { content:""; width:11px; height:11px; flex:none; border:2px solid var(--md-line); border-top-color:var(--md-accent); border-radius:50%; animation:spin .8s linear infinite; }
        .status[data-status="complete"] { color:var(--md-accent); }
        .chevron { width:8px; height:8px; border-right:2px solid currentColor; border-bottom:2px solid currentColor; transform:rotate(45deg); margin:0 3px 4px; flex:none; transition:transform .15s; }
        details[open] .chevron { transform:rotate(225deg); margin-bottom:0; }
        .body { border-top:1px solid var(--md-line); padding:14px 17px 16px; }
        .toolbar { display:flex; align-items:center; gap:6px; flex-wrap:wrap; flex:none; }
        button { border:0; border-radius:18px; font:600 13px/1.4 Roboto,Arial,sans-serif; min-height:34px; padding:7px 15px; cursor:pointer; color:inherit; background:var(--md-surface); }
        button.primary { color:var(--yt-spec-static-brand-white,#fff); background:#1769c3; }
        button.primary:hover { background:#11569f; }
        :host-context(html[dark]) button.primary { color:#0f0f0f; background:var(--md-accent); }
        button:not(:disabled):hover { filter:brightness(1.08); }
        button:disabled { opacity:.55; cursor:default; }
        button:focus-visible, summary:focus-visible { outline:2px solid var(--md-accent); outline-offset:-2px; }
        .message { color:var(--md-muted); font-size:12px; line-height:1.4; overflow-wrap:anywhere; }
        .message.error { color:var(--yt-spec-themed-red,#c52a2a); }
        .meta { color:var(--md-muted); font-size:12px; line-height:1.4; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
        .preview { font-size:14px; max-height:500px; overflow:hidden; overflow-y:auto; }
        .warnings { color:var(--md-muted); font-size:12px; line-height:1.4; overflow-wrap:anywhere; }
        [hidden] { display:none!important; }
        @keyframes spin { to { transform:rotate(360deg); } }
        @media (prefers-reduced-motion:reduce) { .status::before { animation:none!important; } }
        ${MARKDOWN_PREVIEW_CSS}
      </style>
      <details id="details">
        <summary>
          <span class="header-main">
            <span class="header-info"><span class="heading">Video summary</span><span class="status" id="status" role="status">Ready</span><span id="meta" class="meta" hidden></span></span>
            <span class="toolbar"><button type="button" class="primary" id="action">Summarize video</button><button type="button" id="copy" title="Copy raw summary text" hidden>Copy</button></span>
            <span class="chevron" aria-hidden="true"></span>
          </span>
          <span id="message" class="message" role="status"></span>
          <span id="warnings" class="warnings" hidden></span>
        </summary>
        <div class="body" id="body" hidden>
          <article id="preview" class="preview markdown-preview" aria-label="Video summary preview" hidden></article>
        </div>
      </details>`;
    el<HTMLDetailsElement>("details").addEventListener("toggle", () => { if (el<HTMLDetailsElement>("details").open) render(); });
    el<HTMLButtonElement>("action").addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      void performAction();
    });
    el<HTMLButtonElement>("copy").addEventListener("click", async event => {
      event.preventDefault();
      event.stopPropagation();
      const text = state.result?.text ?? state.partialText;
      if (!text) return;
      const button = el<HTMLButtonElement>("copy");
      try {
        await navigator.clipboard.writeText(text);
        actionError = "";
        render();
        button.textContent = "Copied";
        setTimeout(() => { button.textContent = "Copy"; }, 1500);
      } catch { actionError = "Clipboard unavailable. You can select the summary text and copy it."; render(); }
    });
    render();
  }

  function render(): void {
    if (!root) return;
    const running = state.status === "running";
    const result = state.result;
    const text = result?.text ?? state.partialText ?? "";
    const labels: Record<SummaryState["status"], string> = { idle: "Ready", running: state.message || "Generating summary…", complete: "Summary ready", cancelled: "Cancelled", error: "Summary failed" };
    const status = el("status");
    status.textContent = labels[state.status];
    status.title = state.status === "idle" ? "Uses your saved extension summary settings." : labels[state.status];
    status.dataset.status = state.status;
    const action = el<HTMLButtonElement>("action");
    action.textContent = running ? "Cancel summary" : result ? "Regenerate" : "Summarize video";
    action.disabled = busy;
    el<HTMLButtonElement>("copy").hidden = !text;
    const message = el("message");
    message.textContent = actionError || (state.status === "error" ? state.message : "");
    message.hidden = !message.textContent;
    message.classList.toggle("error", Boolean(actionError) || state.status === "error");
    const meta = el("meta");
    const details = [state.sourceDetail, result ? result.complete ? "Full transcript" : "Partial transcript" : text && !running ? "Incomplete draft" : undefined];
    if (running && state.progress?.stage === "transcribing" && state.progress.total > 0) details.push(`${Math.round(100 * state.progress.done / state.progress.total)}% transcribed`);
    if (result && state.startedAt !== undefined && state.updatedAt !== undefined) details.push(`${Math.max(0, (state.updatedAt - state.startedAt) / 1000).toFixed(1)}s total`);
    if (result?.inputTokens !== undefined || result?.outputTokens !== undefined) details.push(`${result.inputTokens ?? 0} in / ${result.outputTokens ?? 0} out tokens`);
    meta.textContent = details.filter(Boolean).join(" · ");
    meta.title = meta.textContent;
    meta.hidden = !meta.textContent;
    const preview = el("preview");
    el("body").hidden = !text;
    preview.hidden = !text;
    // Keep a collapsed panel cheap, even while the model is streaming.
    if (text && el<HTMLDetailsElement>("details").open) renderMarkdown(preview, text);
    if (!text) renderMarkdown(preview, "");
    const warnings = el("warnings");
    warnings.textContent = result?.warnings.join(" · ") ?? "";
    warnings.hidden = !warnings.textContent;
  }

  function accept(next: SummaryState): void {
    if (!videoId || (next.pageUrl && youtubeVideoId(next.pageUrl) !== videoId)) return;
    if (next.id && state.updatedAt !== undefined && next.updatedAt !== undefined && next.updatedAt < state.updatedAt) return;
    if (next.id && next.id === state.id && next.updatedAt === undefined && state.updatedAt !== undefined) return;
    state = next;
    updateVersion++;
    lastUpdate = Date.now();
    render();
  }

  async function request(op: string, id: string, summaryId?: string | null): Promise<SummaryState> {
    const response = await chrome.runtime.sendMessage({ target: "background", op, videoId: id, id: summaryId }) as Result<SummaryState>;
    if (!response?.ok) throw new Error(response && !response.ok ? response.error : "Extension background unavailable");
    return response.value ?? emptySummary();
  }

  async function readState(): Promise<void> {
    if (!videoId || fetching) return;
    const id = videoId, version = pageVersion, revision = updateVersion;
    fetching = true;
    try {
      const next = await request("summary-page-status", id);
      if (version === pageVersion && (revision === updateVersion || next.id)) accept(next);
    } catch { /* The extension may have been reloaded or the tab navigated. */ }
    finally { if (version === pageVersion) fetching = false; }
  }

  async function performAction(): Promise<void> {
    if (busy || !videoId) return;
    const id = videoId, version = pageVersion;
    busy = true;
    actionError = "";
    render();
    try {
      const next = await request(state.status === "running" ? "summary-page-cancel" : "summary-page-start", id, state.id);
      if (version === pageVersion) accept(next);
    } catch (error) { if (version === pageVersion) actionError = reason(error); }
    finally { if (version === pageVersion) { busy = false; render(); } }
  }

  function refresh(): void {
    scheduled = false;
    lastUrl = location.href;
    const next = activeVideoId();
    if (next !== videoId) {
      videoId = next;
      pageVersion++;
      fetching = false;
      busy = false;
      actionError = "";
      state = emptySummary();
      panel?.remove();
      panel = undefined;
      root = undefined;
      if (videoId) void readState();
    }
    if (!videoId) return;
    const mount = placement();
    if (!mount) return;
    if (!panel) createPanel();
    if (panel!.parentElement !== mount.parent || (mount.before !== panel && panel!.nextElementSibling !== mount.before))
      mount.parent.insertBefore(panel!, mount.before);
  }

  function scheduleRefresh(): void {
    if (scheduled) return;
    scheduled = true;
    setTimeout(refresh, 80);
  }

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== chrome.runtime.id || message?.target !== "summary-page" || message.op !== "state") return;
    if (activeVideoId() !== videoId) refresh();
    accept(message.summary as SummaryState);
  });
  const observer = new MutationObserver(() => {
    if (location.href !== lastUrl || (videoId && (!panel?.isConnected || (panel.parentElement?.id === "below" && panel.previousElementSibling))))
      scheduleRefresh();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  for (const event of ["yt-navigate-finish", "yt-page-data-updated", "popstate"]) window.addEventListener(event, scheduleRefresh);
  setInterval(() => { if (state.status === "running" && Date.now() - lastUpdate > 2000) void readState(); }, 2000);
  refresh();
})();
