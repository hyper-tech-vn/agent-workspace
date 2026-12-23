import { createServer } from "node:http";
import { maxImageBytes, previewRequest } from "./contract.mjs";

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16 * 1024) throw Error("QA request is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function qaServer(capture) {
  let busy = false;
  return createServer({ requestTimeout: 15000, headersTimeout: 5000, connectionsCheckingInterval: 1000 }, async (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200).end("ok");
      return;
    }
    if (req.method !== "POST" || req.url !== "/screenshot") {
      res.writeHead(404).end();
      return;
    }
    if (busy) {
      res.writeHead(429, { "Retry-After": "2" }).end("QA browser is in use");
      return;
    }
    busy = true;
    const cancel = new AbortController();
    const disconnect = () => { if (!res.writableEnded) cancel.abort(); };
    res.once("close", disconnect);
    try {
      let request;
      try {
        if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? ""))
          throw Error("QA requires JSON");
        request = previewRequest(await readJson(req), req.socket.remoteAddress);
      } catch {
        if (!res.destroyed) res.writeHead(400).end("Invalid QA request");
        return;
      }
      const png = await capture(request, cancel.signal);
      if (!Buffer.isBuffer(png) || png.length > maxImageBytes)
        throw Error("QA image exceeds its artifact limit");
      if (!res.destroyed)
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" }).end(png);
    } catch {
      if (!res.destroyed) res.writeHead(422).end("Preview or browser assertions did not complete");
    } finally {
      res.off("close", disconnect);
      busy = false;
    }
  });
}
