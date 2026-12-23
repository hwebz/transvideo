import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchYouTubeTranscript, youtubeVideoId, OpenAiSummaryProvider, VideoSummarizer } from "../dist/core/index.js";

test("public YouTube caption provider falls back after a rate limit and sends only the video ID", async () => {
  const id = "_DrNFrrr_vk";
  const calls = [];
  const result = await fetchYouTubeTranscript(`https://www.youtube.com/watch?v=${id}&t=52s`, "en", new AbortController().signal, {
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (calls.length === 1) return new Response("", { status: 429 });
      return Response.json({ ok: true, videoId: id, selectedLang: "en", transcript: [{ text: "First caption", start: 0, dur: 3 }] });
    }
  });
  assert.equal(youtubeVideoId("https://example.org/watch?v=" + id), undefined);
  assert.equal(youtubeVideoId(`https://youtu.be/${id}?t=52`), id);
  assert.equal(result.provider, "TranscribeYouTube");
  assert.equal(result.cues[0].end, 3);
  assert.equal(calls[0].url, `https://api.freetranscriptapi.com/v1/transcript?video_url=${id}&lang=en`);
  assert.equal(JSON.parse(calls[1].init.body).url, `https://www.youtube.com/watch?v=${id}`);
  assert.ok(calls.every(call => call.init.credentials === "omit"));
});

test("OpenAI summary streams fragmented events and captures final token usage", async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"reasoning_content":"hidden"}}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"First "}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"point."},"finish_reason":"stop"}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":12}}\n\ndata: [DONE]\n\n'
  ];
  const bytes = new TextEncoder().encode(chunks.join(""));
  const provider = new OpenAiSummaryProvider({ baseUrl: "http://localhost:20128/v1", model: "mock",
    fetch: async (_url, init) => {
      assert.equal(JSON.parse(init.body).stream, true);
      const body = new ReadableStream({ start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      } });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    } });
  const previews = [];
  const result = await provider.summarize({ language: "en", phase: "final", content: "Transcript", complete: true },
    new AbortController().signal, text => previews.push(text));
  assert.deepEqual(previews, ["First ", "First point."]);
  assert.equal(result.text, "First point.");
  assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 12 });
});

function delayedSummaryStream(events, signal, intervalMs, close = true) {
  const encoder = new TextEncoder();
  let timer;
  let onAbort;
  const cleanup = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  };
  return new Response(new ReadableStream({
    start(controller) {
      let index = 0;
      onAbort = () => { cleanup(); controller.error(new Error("Mock stream aborted")); };
      signal.addEventListener("abort", onAbort, { once: true });
      const send = () => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(events[index++])}\n\n`));
        if (index < events.length) timer = setTimeout(send, intervalMs);
        else if (close) { cleanup(); controller.close(); }
      };
      send();
    },
    cancel: cleanup
  }), { headers: { "content-type": "text/event-stream" } });
}

test("active summary stream can exceed the request deadline while tokens continue arriving", async () => {
  const provider = new OpenAiSummaryProvider({ baseUrl: "http://localhost:20128/v1", model: "mock", timeoutMs: 230,
    fetch: async (_url, init) => delayedSummaryStream([
      { choices: [{ delta: { reasoning_content: "thinking" } }] },
      { choices: [{ delta: { content: "The " } }] },
      { choices: [{ delta: { content: "long " } }] },
      { choices: [{ delta: { content: "summary " } }] },
      { choices: [{ delta: { content: "finished." }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 200, completion_tokens: 20 } }
    ], init.signal, 90) });
  const started = Date.now();
  const result = await provider.summarize({ language: "en", phase: "final", content: "Transcript", complete: true },
    new AbortController().signal, () => {});
  assert.ok(Date.now() - started > 230);
  assert.equal(result.text, "The long summary finished.");
  assert.equal(result.usage.inputTokens, 200);
});

test("a completed stream remains successful when the gateway leaves the connection open", async () => {
  const provider = new OpenAiSummaryProvider({ baseUrl: "http://localhost:20128/v1", model: "mock", timeoutMs: 180,
    fetch: async (_url, init) => delayedSummaryStream([
      { choices: [{ delta: { content: "Complete summary." }, finish_reason: "stop" }] }
    ], init.signal, 0, false) });
  const result = await provider.summarize({ language: "en", phase: "final", content: "Transcript", complete: true },
    new AbortController().signal, () => {});
  assert.equal(result.text, "Complete summary.");
});

test("an interrupted final stream preserves its partial text instead of retrying and clearing it", async () => {
  let requests = 0;
  const provider = new OpenAiSummaryProvider({ baseUrl: "http://localhost:20128/v1", model: "mock",
    fetch: async (_url, init) => {
      requests++;
      return delayedSummaryStream([{ choices: [{ delta: { content: "Partial summary." } }] }], init.signal, 0);
    } });
  const previews = [];
  await assert.rejects(new VideoSummarizer(provider).summarize({ media: { id: "video" }, transcript: {
    complete: true, cues: [{ id: "one", start: 0, end: 2, text: "Source speech" }] } },
  { language: "en", onText: text => previews.push(text) }), /partial draft has been preserved/);
  assert.equal(requests, 1);
  assert.deepEqual(previews, ["", "Partial summary."]);
});

test("summary continues with a JSON completion when a gateway rejects streaming", async () => {
  const requests = [];
  const provider = new OpenAiSummaryProvider({ baseUrl: "http://localhost:20128/v1", model: "mock",
    fetch: async (_url, init) => {
      requests.push(JSON.parse(init.body));
      if (requests.length === 1) return new Response("", { status: 400 });
      return Response.json({ choices: [{ message: { content: "Summary" }, finish_reason: "stop" }] });
    } });
  const result = await new VideoSummarizer(provider).summarize({ media: { id: "video" }, transcript: {
    complete: true, cues: [{ id: "one", start: 0, end: 2, text: "Source speech" }] } }, { language: "en", onText: () => {} });
  assert.equal(requests[0].stream, true);
  assert.equal(requests[1].stream, undefined);
  assert.equal(result.text, "Summary");
  assert.equal(result.requests, 2);
});

test("compact summary packs a long timed transcript into a single request without dropping speech", async () => {
  const cues = Array.from({ length: 200 }, (_, i) => ({ id: String(i), start: i * 4, end: i * 4 + 3,
    text: `Sentence ${i}: ${"important information ".repeat(3)}` }));
  const calls = [];
  const preview = [];
  const provider = { id: "mock", async summarize(request, _signal, onText) {
    calls.push(request);
    onText?.("First");
    return { text: "First summary", usage: { inputTokens: 1, outputTokens: 1 } };
  } };
  const result = await new VideoSummarizer(provider).summarize({ media: { id: "video", durationSec: 800 },
    transcript: { cues, complete: true }, sourceKind: "captions" }, { language: "en", onText: text => preview.push(text) });
  assert.equal(calls.length, 1);
  assert.equal(result.requests, 1);
  assert.equal(result.source, "captions");
  assert.equal(result.cueCount, cues.length);
  for (const cue of cues) assert.ok(calls[0].content.includes(cue.text.trim()));
  assert.match(calls[0].content, /\[00:01:00\]/);
  assert.deepEqual(preview, ["", "First", "First summary"]);
});
