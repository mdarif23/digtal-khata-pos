// Test-only loopback relay between an enrolled shop and its disposable cloud.
// Hold one successful event response until the worker is killed. Never log credentials.
import { createServer, request } from "node:http";
import { once } from "node:events";

export async function shopLink(cloudPort: number) {
  let state: "up" | "armed" | "down" = "up";
  let heldAt = 0;
  let blocked = 0;
  let throttleNext = false;
  let throttledAt = 0;
  let resumedAt = 0;
  const retrySeconds = 7;
  let watchPages = false;
  let withheld = false;
  const pages: number[] = [];
  const server = createServer((req, res) => {
    if (state === "down") {
      blocked++;
      req.socket.destroy();
      return;
    }
    if (throttleNext) {
      throttleNext = false;
      throttledAt = performance.now();
      req.resume();
      res.writeHead(429, { "Retry-After": String(retrySeconds) });
      res.end("Wait before retrying the terminal.");
      return;
    }
    if (throttledAt && !resumedAt) resumedAt = performance.now();
    // Observe only the page index. Never retain session headers or response bodies.
    let page: number | undefined;
    if (watchPages && req.url === "/api/sync/revisions") {
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.once("end", () => {
        page = JSON.parse(body).page;
        if (typeof page === "number") pages.push(page);
      });
    }
    const upstream = request(
      {
        hostname: "127.0.0.1",
        port: cloudPort,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: "127.0.0.1:" + cloudPort },
      },
      (reply) => {
        if (page === 1 && !withheld && reply.statusCode === 200) {
          reply.once("end", () => {
            withheld = true;
            state = "down";
          });
          reply.resume();
          return;
        }
        if (
          state === "armed" &&
          req.method === "POST" &&
          req.url === "/api/sync/events" &&
          reply.statusCode === 200
        ) {
          reply.once("end", () => {
            state = "down";
            heldAt = performance.now();
            // Leave this socket unanswered. The test checks the durable receipt
            // independently and stops the actual shop process before its timeout.
          });
          reply.resume();
          return;
        }
        res.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on("error", () => res.destroy());
    res.once("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test link");
  return {
    origin: "http://127.0.0.1:" + address.port,
    interruptSecondPage() { watchPages = true; },
    interrupted: () => withheld,
    pageRequests: () => [...pages],
    arm() {
      state = "armed";
    },
    heldAt: () => heldAt,
    blocked: () => blocked,
    throttleOnce() { throttleNext = true; },
    retryWindow: () => ({ requiredMs: retrySeconds * 1000, waitedMs: resumedAt - throttledAt }),
    reconnect() {
      state = "up";
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
