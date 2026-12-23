import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { lookup } from "node:dns/promises";
import { randomUUID } from "node:crypto";

function publicIpv4(address) {
  const [a, b, c] = address.split(".").map(Number);
  return a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || b === 0 || b === 2)) &&
    !(a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) && !(a === 203 && b === 0 && c === 113);
}

/** Pin the media URL and address selected by the browser. The relay has no
 * arbitrary destination parameter, cookies, redirects or credentials. */
export async function openProgressive(body, port, ttl) {
  const source = new URL(String(body.url));
  const page = new URL(String(body.pageUrl));
  const duration = Number(body.duration);
  const mime = String(body.mime || "").split(";")[0].toLowerCase();
  const format = /^(?:video|audio)\/mp4$/.test(mime) ? "mov" :
    /^(?:video|audio)\/webm$/.test(mime) ? "matroska" : undefined;
  if (!format || !["http:", "https:"].includes(source.protocol) ||
      source.username || source.password || !Number.isFinite(duration) || duration <= 0)
    throw new Error("Unsupported progressive media");
  const loopback = ["127.0.0.1", "localhost"].includes(source.hostname);
  if (loopback && (source.origin !== page.origin || !source.port || [String(port), "20128"].includes(source.port)))
    throw new Error("Local media must come from the selected video page origin");
  const addresses = await lookup(source.hostname, { family: 4, all: true });
  if (!addresses.length || addresses.some(item => loopback ? item.address !== "127.0.0.1" : !publicIpv4(item.address)))
    throw new Error("Progressive media address is unavailable");
  const sessionId = randomUUID();
  return { sessionId, kind: "progressive", format, duration, source, address: addresses[0].address,
    url: "http://127.0.0.1:" + port + "/media/" + sessionId, headers: {}, expiresAt: Date.now() + ttl };
}

export function relayProgressive(entry, req, res) {
  const range = req.headers.range;
  if (range && !/^bytes=\d+-\d*$/.test(range)) { res.writeHead(416).end(); return; }
  const send = entry.source.protocol === "https:" ? httpsRequest : httpRequest;
  const upstream = send(entry.source, {
    method: req.method, family: 4,
    lookup: (_host, options, callback) => options.all
      ? callback(null, [{ address: entry.address, family: 4 }])
      : callback(null, entry.address, 4),
    headers: { ...(range ? { Range: range } : {}), "Accept-Encoding": "identity" },
    timeout: 15000
  }, response => {
    if ((range && response.statusCode !== 206) || ![200, 206, 416].includes(response.statusCode) ||
        (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")) {
      response.destroy();
      res.writeHead(502).end();
      return;
    }
    const headers = {};
    for (const key of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      if (response.headers[key] !== undefined) headers[key] = response.headers[key];
    }
    res.writeHead(response.statusCode, headers);
    response.on("error", () => res.destroy());
    response.pipe(res);
  });
  upstream.on("timeout", () => upstream.destroy());
  upstream.on("error", () => { if (!res.headersSent) res.writeHead(502).end(); else res.destroy(); });
  res.on("close", () => upstream.destroy());
  upstream.end();
}
