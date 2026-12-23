import { LiveCaptionAssembler, layoutSubtitle, type Cue } from "../../src/core/index.js";
import type { DemoConfig, RunState, VideoClock } from "./shared.js";

(() => {
  const marker = globalThis as typeof globalThis & { __transVideoCoreContent?: boolean };
  if (marker.__transVideoCoreContent) return;
  marker.__transVideoCoreContent = true;
  let host: HTMLDivElement | undefined;
  let shadow: ShadowRoot | undefined;
  let subtitleVisible = false;
  let runId: string | null = null;
  let current: RunState | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let layoutTimer: ReturnType<typeof setInterval> | undefined;
  let captions = new LiveCaptionAssembler();
  let captionSequence = 0;
  let previousTime = 0;
  let ducked: { video: HTMLVideoElement; original: number; applied: number } | undefined;
  let controlledVideo: HTMLVideoElement | undefined;
  let clockTimer: ReturnType<typeof setInterval> | undefined;
  let holding = false;
  let resumeWanted = false;
  let internalPause = false;
  let seekId = 0;
  let lastSeeking = false;
  let monitorVod = false;
  let sourceIdentity: { url: string; duration: number } | undefined;
  let sourceChanged = false;
  let playerIndex: number | undefined;
  let closedShadowPlayer = false;
  let lastVideoSearch = 0;
  let lastVideoCandidate: HTMLVideoElement | undefined;
  let playerWaiting = false;

  function video(): HTMLVideoElement | undefined {
    if (controlledVideo?.isConnected) return controlledVideo;
    if (playerIndex !== undefined && !closedShadowPlayer) {
      const selected = document.querySelectorAll("video")[playerIndex];
      if (selected) return selected;
    }
    if (performance.now() - lastVideoSearch < 400 && (!lastVideoCandidate || lastVideoCandidate.isConnected)) return lastVideoCandidate;
    lastVideoSearch = performance.now();
    const open: HTMLVideoElement[] = [], closed: HTMLVideoElement[] = [], hosts: HTMLElement[] = [];
    const visit = (root: Document | ShadowRoot, inClosed: boolean) => {
      (inClosed ? closed : open).push(...root.querySelectorAll("video"));
      for (const element of root.querySelectorAll<HTMLElement>("*")) {
        if (element.shadowRoot) visit(element.shadowRoot, inClosed);
        else if (closedShadowPlayer && element instanceof HTMLElement) hosts.push(element);
      }
    };
    visit(document, false);
    if (closedShadowPlayer && chrome.dom?.openOrClosedShadowRoot) for (let i = 0; i < hosts.length; i++) {
      try { const root = chrome.dom.openOrClosedShadowRoot(hosts[i]!); if (root?.mode === "closed") visit(root, true); } catch { /* Removed host. */ }
    }
    const videos = closedShadowPlayer ? closed : open;
    if (playerIndex !== undefined && videos[playerIndex]) return lastVideoCandidate = videos[playerIndex];
    const yt = videos.find(video => video.classList.contains("html5-main-video"));
    if (yt) return lastVideoCandidate = yt;
    return lastVideoCandidate = videos.sort((a, b) => {
      const ar = a.getBoundingClientRect(), br = b.getBoundingClientRect();
      return br.width * br.height - ar.width * ar.height;
    })[0];
  }

  function position(): void {
    if (!host) return;
    const fullscreen = document.fullscreenElement;
    const parent = fullscreen && fullscreen.tagName !== "VIDEO" ? fullscreen : document.documentElement;
    if (host.parentElement !== parent) parent.append(host);
    let rect = video()?.getBoundingClientRect();
    if (rect && (Math.min(innerWidth, rect.right) - Math.max(0, rect.left) < 80 ||
        Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top) < 60)) rect = undefined;
    if ((!rect || rect.width < 80 || rect.height < 60) && current?.sourceKind === "live-audio" && current.prefetchFailure) {
      // A top-document live fallback can place the overlay above the visible
      // iframe even when the browser prohibits injection into that iframe.
      rect = [...document.querySelectorAll("iframe")].map(frame => frame.getBoundingClientRect())
        .filter(bounds => bounds.width >= 120 && bounds.height >= 65 && bounds.right > 0 && bounds.bottom > 0 &&
          bounds.left < innerWidth && bounds.top < innerHeight)
        .sort((a, b) => b.width * b.height - a.width * a.height)[0] ?? rect;
    }
    const left = rect && rect.width > 80 ? Math.max(0, rect.left) : 0;
    const top = rect && rect.height > 60 ? Math.max(0, rect.top) : 0;
    const right = rect && rect.width > 80 ? Math.min(innerWidth, rect.right) : innerWidth;
    const bottom = rect && rect.height > 60 ? Math.min(innerHeight, rect.bottom) : innerHeight;
    host.style.left = `${left}px`;
    host.style.top = `${top}px`;
    host.style.width = `${Math.max(0, right - left)}px`;
    host.style.height = `${Math.max(0, bottom - top)}px`;
    host.style.display = subtitleVisible && right - left > 80 && bottom - top > 70 ? "block" : "none";
  }

  function createOverlay(): void {
    if (host?.isConnected) return;
    host = document.createElement("div");
    host.id = "transvideo-core-overlay";
    Object.assign(host.style, { position: "fixed", zIndex: "2147483647", pointerEvents: "none", margin: "0",
      padding: "0", border: "0", background: "transparent" });
    shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        * { box-sizing: border-box; }
        .wrap { position:absolute; bottom:9%; left:50%; transform:translateX(-50%); width:max-content;
          max-width:calc(100% - 28px); max-height:85%; font-family:system-ui,-apple-system,"Segoe UI",sans-serif; color:#f4f9f6; }
        .bar { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:7px;
          background:rgba(9,27,26,.94); border:1px solid rgba(141,241,202,.35); border-radius:10px 10px 0 0;
          font-size:12px; line-height:1.4; padding:6px 10px; width:100%; }
        .brand { font-weight:750; color:#a8f4d2; display:inline-flex; align-items:center; gap:6px; }
        .dot { width:7px; height:7px; border-radius:50%; background:#8df1ca; display:inline-block; }
        .metrics { display:flex; flex-wrap:wrap; gap:10px; color:#b6c9c1; font-variant-numeric:tabular-nums; }
        .metrics b { color:#f3f8f5; font-weight:650; }
        .stop { pointer-events:auto; border:1px solid #536b61; color:#eaf5ef; background:#203934;
          padding:3px 9px; border-radius:6px; cursor:pointer; font-size:11px; font-family:inherit; }
        .card { background:rgba(6,14,15,.89); border:1px solid rgba(141,241,202,.25); border-top:0;
          border-radius:0 0 12px 12px; padding:10px 16px 12px; text-align:center; width:100%;
          min-width:min(360px,80vw); max-width:min(760px,90vw); overflow-wrap:anywhere; }
        .original { color:#b7c7c3; font-size:clamp(13px,1.25vw,17px); line-height:1.35; margin-bottom:4px; }
        .translated { font-weight:650; font-size:clamp(18px,2vw,28px); line-height:1.3; letter-spacing:.005em; }
        .note { color:#b6c9c1; font-size:13px; line-height:1.4; }
        .error { color:#ffd1b9; }
        [hidden] { display:none!important; }
      </style>
      <div class="wrap">
        <div class="bar">
          <span class="brand"><span class="dot"></span>TransVideo Core</span>
          <span class="metrics"><span>STT <b id="stt">—</b></span><span>Dịch <b id="llm">—</b></span><span><span id="lagLabel">Độ trễ</span> <b id="lag">—</b></span></span>
          <button class="stop" id="stop" type="button">Dừng</button>
        </div>
        <div class="card">
          <div class="original" id="original" hidden></div>
          <div class="translated" id="translated" aria-live="polite"></div>
          <div class="note" id="note"></div>
        </div>
      </div>`;
    shadow.getElementById("stop")!.addEventListener("click", () => {
      if (current?.status === "running" || current?.status === "starting")
        void chrome.runtime.sendMessage({ target: "background", op: "stop", runId }).catch(() => {});
      else { host?.remove(); host = undefined; shadow = undefined; }
    });
    position();
  }

  const ms = (value?: number) => value === undefined ? "—" : `${(value / 1000).toFixed(1)}s`;
  function setText(element: HTMLElement, value: string): void {
    if (element.textContent !== value) element.textContent = value;
  }

  function render(run: RunState): void {
    if (runId !== run.runId) return;
    current = run;
    createOverlay();
    const root = shadow!;
    const text = root.getElementById("translated")!;
    const original = root.getElementById("original")!;
    const note = root.getElementById("note")!;
    setText(root.getElementById("stt")!, ms(run.sttMs));
    setText(root.getElementById("llm")!, ms(run.llmMs));
    setText(root.getElementById("lag")!, ms(run.latencyMs));
    setText(root.getElementById("stop")!, run.status === "running" || run.status === "starting" ? "Dừng" : "Đóng");
    const vod = run.sourceKind?.startsWith("vod-");
    setText(root.getElementById("lagLabel")!, vod ? "Nạp trước" : "Độ trễ");
    const clockReady = run.sourceKind !== "live-audio" || run.captureStartedAt !== undefined;
    const t = run.sourceKind === "live-audio"
      ? clockReady ? Math.max(0, (Date.now() - run.captureStartedAt!) / 1000) : Number.NaN
      : video()?.currentTime ?? Number.NaN;
    const sourceCue = Number.isFinite(t) ? run.history.find(cue => cue.start <= t && cue.end > t) : undefined;
    const now = Date.now();
    const liveCue = run.sourceKind === "live-audio" ? [...run.history].reverse().find(cue => {
      if (cue.receivedAt === undefined) return false;
      const holdMs = Math.max(3500, Math.min(6500, (cue.end - cue.start) * 1000 + 2000));
      return now - cue.receivedAt <= holdMs;
    }) : undefined;
    const speakingCues = run.activeVoiceCueIds?.length
      ? run.history.filter(cue => run.activeVoiceCueIds?.includes(cue.id)) : [];
    const speakingCue = Number.isFinite(t)
      ? speakingCues.find(cue => cue.start <= t && cue.end > t)
      : undefined;
    const cue = speakingCue ?? liveCue ?? sourceCue;
    const showCue = run.status === "running" && Boolean(cue && (cue.translated || cue.text));
    subtitleVisible = showCue;

    if (host) {
      host.dataset.cueId = cue?.id ?? "";
      host.dataset.cueStart = String(cue?.start ?? "");
      host.dataset.cueEnd = String(cue?.end ?? "");
      host.dataset.voiceActive = speakingCue ? "1" : "0";
    }
    if (showCue && cue) {
      if (vod) {
        // A complete spoken sentence may span several readable subtitle pages.
        // Paginate by the same media timestamp while the full voice clip continues.
        const at = Math.max(cue.start, Math.min(t, cue.end - 0.001));
        const translatedPages = layoutSubtitle(cue, 56, 3);
        const page = translatedPages.find(part => part.start <= at && part.end > at) ?? translatedPages.at(-1);
        const sourcePages = layoutSubtitle({ id: cue.id, start: cue.start, end: cue.end, text: cue.text }, 75, 3);
        const sourcePage = sourcePages.find(part => part.start <= at && part.end > at) ?? sourcePages.at(-1);
        setText(original, sourcePage?.lines.join(" ") ?? cue.text);
        setText(text, page?.lines.join(" ") ?? (cue.translated || cue.text));
        setText(root.getElementById("lag")!, `${(run.readyAheadSec ?? 0).toFixed(1)}s`);
      } else {
        setText(original, cue.text);
        setText(text, cue.translated || cue.text);
      }
      original.hidden = !run.bilingual || !cue.text || !cue.translated || cue.quality === "source";
    } else {
      setText(original, "");
      setText(text, "");
      original.hidden = true;
    }
    const untranslated = showCue && cue?.quality === "source";
    setText(note, untranslated ? "Chưa dịch được câu này" : "");
    note.classList.remove("error");
    note.hidden = !untranslated;
    position();
  }

  function restoreVolume(): void {
    if (!ducked) return;
    if (Math.abs(ducked.video.volume - ducked.applied) < 0.02) ducked.video.volume = ducked.original;
    ducked = undefined;
  }

  function duck(gain: number): void {
    if (!Number.isFinite(gain) || gain >= 1) { restoreVolume(); return; }
    const el = video();
    if (!el) return;
    if (ducked?.video !== el) { restoreVolume(); ducked = { video: el, original: el.volume, applied: el.volume }; }
    if (Math.abs(el.volume - ducked!.applied) >= 0.02) ducked!.original = el.volume;
    ducked!.applied = Math.max(0, Math.min(1, ducked!.original * gain));
    el.volume = ducked!.applied;
  }

  function visibleCaption(el: HTMLVideoElement): string {
    const youtube = [...document.querySelectorAll<HTMLElement>(".ytp-caption-segment")]
      .filter(node => node.getClientRects().length > 0).map(node => node.textContent?.trim() ?? "").join(" ").trim();
    if (youtube) return youtube;
    for (const track of el.textTracks) {
      if (track.mode !== "showing" || !track.activeCues) continue;
      const active = Array.from(track.activeCues).map(cue => "text" in cue ? String((cue as VTTCue).text) : "");
      if (active.length) return active.join(" ");
    }
    return "";
  }

  function sendCues(cues: Cue[]): void {
    for (const cue of cues) {
      void chrome.runtime.sendMessage({
        target: "background", op: "caption", runId, cue: { ...cue, id: `dom-${captionSequence++}` }
      }).catch(() => {});
    }
  }

  function tickCaptions(): void {
    if (current?.status !== "running") return;
    const el = video();
    if (!el || el.paused) return;
    const time = el.currentTime;
    if (time < previousTime - 0.3 || time > previousTime + 3) captions = new LiveCaptionAssembler();
    previousTime = time;
    const text = visibleCaption(el);
    sendCues(text ? captions.push({ text, timeSec: time }) : captions.flush(time, true));
  }

  function sendClock(): void {
    if (sourceChanged) return;
    if (monitorVod) {
      const selected = video();
      if (!selected && controlledVideo && !controlledVideo.isConnected && current?.status === "running") {
        invalidateSource();
        return;
      }
      if (current && ["starting", "running"].includes(current.status) && selected && (current.status === "starting" || current.sourceKind?.startsWith("vod-"))) {
        const url = selected.currentSrc || selected.src;
        const duration = selected.duration;
        if (sourceIdentity && ((url && sourceIdentity.url && url !== sourceIdentity.url) ||
            (Number.isFinite(duration) && Math.abs(duration - sourceIdentity.duration) > 2))) {
          invalidateSource();
          return;
        }
        if (!sourceIdentity && url && Number.isFinite(duration)) sourceIdentity = { url, duration };
      }
      if (selected && selected !== controlledVideo) {
        detachClock();
        attachClock(selected);
        seekId++;
      }
      // Some players retry play() or replace their media element during startup.
      // Keep the visible video paused until the synchronization gate releases it.
      if (holding && controlledVideo && !controlledVideo.paused) {
        resumeWanted = true;
        internalPause = true;
        controlledVideo.pause();
      }
    }
    if (!runId || !current) return;
    const el = controlledVideo;
    if (el && current.sourceKind?.startsWith("vod-")) {
      const clock: VideoClock = { timeSec: el.currentTime, paused: el.paused || el.ended ||
        playerWaiting || el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA, seeking: el.seeking,
        playbackRate: el.playbackRate, seekId };
      void chrome.runtime.sendMessage({ target: "offscreen", op: "clock", runId, clock }).catch(() => {});
    }
    render(current);
  }

  function setHold(hold: boolean): void {
    const el = controlledVideo;
    if (!el) return;
    if (hold) {
      if (!holding) resumeWanted = !el.paused;
      holding = true;
      if (!el.paused) {
        internalPause = true;
        el.pause();
      }
    } else if (holding) {
      holding = false;
      const resume = resumeWanted;
      resumeWanted = false;
      if (resume && el.paused && !el.ended) void el.play().catch(() => {});
    }
  }

  function onPlay(): void {
    if (holding && controlledVideo) {
      resumeWanted = true;
      internalPause = true;
      controlledVideo.pause();
    }
    sendClock();
  }
  function onPause(): void {
    if (internalPause) internalPause = false;
    else if (holding) resumeWanted = false;
    sendClock();
  }
  function onSeeking(): void {
    if (!lastSeeking) { seekId++; lastSeeking = true; }
    if (current?.sourceKind?.startsWith("vod-") && controlledVideo) {
      const t = controlledVideo.currentTime;
      if (!current.readyRanges?.some(range => range.start <= t && range.end > t + 0.5)) setHold(true);
    }
    sendClock();
  }
  function onSeeked(): void { lastSeeking = false; sendClock(); }
  function onWaiting(): void { playerWaiting = true; sendClock(); }
  function onPlaying(): void { playerWaiting = false; sendClock(); }
  function invalidateSource(): void {
    if (sourceChanged) return;
    sourceChanged = true;
    setHold(true);
    void chrome.runtime.sendMessage({ target: "offscreen", op: "source-changed", runId }).catch(() => {});
    void chrome.runtime.sendMessage({ target: "background", op: "source-changed", runId }).catch(() => {});
  }
  function onEmptied(): void {
    if (current?.status === "running" && sourceIdentity) invalidateSource();
  }
  function attachClock(el: HTMLVideoElement): void {
    controlledVideo = el;
    lastSeeking = false;
    playerWaiting = false;
    el.addEventListener("play", onPlay);
    el.addEventListener("pause", onPause);
    el.addEventListener("seeking", onSeeking);
    el.addEventListener("seeked", onSeeked);
    el.addEventListener("ratechange", sendClock);
    el.addEventListener("waiting", onWaiting);
    el.addEventListener("playing", onPlaying);
    el.addEventListener("ended", sendClock);
    el.addEventListener("durationchange", sendClock);
    el.addEventListener("emptied", onEmptied);
  }

  function detachClock(): void {
    if (!controlledVideo) return;
    controlledVideo.removeEventListener("play", onPlay);
    controlledVideo.removeEventListener("pause", onPause);
    controlledVideo.removeEventListener("seeking", onSeeking);
    controlledVideo.removeEventListener("seeked", onSeeked);
    controlledVideo.removeEventListener("ratechange", sendClock);
    controlledVideo.removeEventListener("waiting", onWaiting);
    controlledVideo.removeEventListener("playing", onPlaying);
    controlledVideo.removeEventListener("ended", sendClock);
    controlledVideo.removeEventListener("durationchange", sendClock);
    controlledVideo.removeEventListener("emptied", onEmptied);
    controlledVideo = undefined;
  }

  function cleanup(): void {
    if (timer !== undefined) clearInterval(timer);
    if (layoutTimer !== undefined) clearInterval(layoutTimer);
    timer = layoutTimer = undefined;
    if (clockTimer !== undefined) clearInterval(clockTimer);
    clockTimer = undefined;
    setHold(false);
    detachClock();
    monitorVod = false;
    sourceIdentity = undefined;
    sourceChanged = false;
    holding = resumeWanted = internalPause = false;
    restoreVolume();
  }

  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (msg?.target !== "content" || sender.id !== chrome.runtime.id) return;
    if (msg.op === "setup") {
      cleanup();
      runId = msg.run.runId;
      current = msg.run;
      playerIndex = msg.run.playerIndex;
      closedShadowPlayer = Boolean(msg.run.closedShadowPlayer);
      lastVideoSearch = -Infinity;
      lastVideoCandidate = undefined;
      captions = new LiveCaptionAssembler();
      captionSequence = 0;
      previousTime = 0;
      render(msg.run);
      const config = msg.config as DemoConfig;
      const el = video();
      seekId = 0;
      if (config.mode !== "live") {
        monitorVod = true;
        if (el) {
          const url = el.currentSrc || el.src;
          if (url && Number.isFinite(el.duration)) sourceIdentity = { url, duration: el.duration };
          attachClock(el); setHold(true);
        }
        else holding = true;
      }
      // Keep the visible subtitle tied to media time even for live caption and
      // captured-audio modes. Rendering only changes text when the active cue does.
      clockTimer = setInterval(sendClock, 60);
      if (config.mode === "captions" || config.mode === "auto") timer = setInterval(() => {
        if (current?.sourceKind === "live-captions") tickCaptions();
      }, 150);
      layoutTimer = setInterval(position, 400);
    } else if (msg.op === "state" && msg.run?.runId === runId) {
      render(msg.run);
      if (msg.run.sourceKind?.startsWith("vod-") && !controlledVideo) {
        const el = video();
        if (el) { attachClock(el); setHold(Boolean(msg.run.buffering)); }
      }
      if (msg.run.sourceKind?.startsWith("vod-") && msg.run.status === "running") setHold(Boolean(msg.run.buffering));
      if (["stopped", "complete", "error"].includes(msg.run.status)) cleanup();
    } else if (msg.runId === runId && msg.op === "duck") duck(Number(msg.gain));
    else if (msg.runId === runId && msg.op === "buffering") { setHold(Boolean(msg.hold)); sendClock(); }
    else if (msg.runId === runId && msg.op === "stop") cleanup();
  });
})();
