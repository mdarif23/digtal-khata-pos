import type { Response } from "express";

// Event streams are deliberately long-lived. End them on shutdown so
// server.close() can drain ordinary requests and in-flight transactions.
const streams = new Set<Response>();
let shuttingDown = false;
export const eventStreamCount = () => streams.size;

export function trackEventStream(res: Response, onClose: () => void) {
  // A display can disconnect while its token lookup is still awaiting SQL.
  if (shuttingDown || res.destroyed || res.writableEnded) {
    if (!res.destroyed && !res.writableEnded) res.end();
    onClose();
    return;
  }
  streams.add(res);
  const heartbeat = setInterval(() => writeEvent(res, ": heartbeat\n\n"), 25_000);
  res.once("close", () => {
    clearInterval(heartbeat);
    streams.delete(res);
    onClose();
  });
}

export function writeEvent(res: Response, frame: string): boolean {
  // A disconnected or non-reading consumer must not grow the write queue
  // indefinitely. EventSource reconnects and obtains fresh state.
  if (res.destroyed || res.writableEnded) return false;
  if (res.writableLength >= 256 * 1024) {
    res.destroy();
    return false;
  }
  try {
    res.write(frame);
    return true;
  } catch {
    res.destroy?.();
    return false;
  }
}

export function drainEventStreams() {
  for (const res of streams) res.end();
}

// A display authentication query can complete after server.close() starts.
export function stopEventStreams() {
  shuttingDown = true;
  drainEventStreams();
}
