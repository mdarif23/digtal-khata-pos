import { createHash } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import { downloadPage } from "@/lib/downloads";

type Params = { platform: string; version: string; filename: string };
const unavailable = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });

// Optional same-site delivery from a read-only, administrator-managed directory.
// Use only the two canonical manifest names. Never resolve a user-supplied path.
export async function GET(request: Request, context: { params: Promise<Params> }) {
  const { platform, version, filename } = await context.params;
  const root = process.env.EZPOS_RELEASE_DIR;
  const host = request.headers.get("host");
  const pair = downloadPage(host)?.installers;
  if (!pair || !root || !isAbsolute(root) || (platform !== "windows" && platform !== "android"))
    return unavailable();
  const release = pair[platform];
  const url = new URL(release.url);
  const name = url.pathname.split("/").at(-1)!;
  if (url.host !== host?.toLowerCase() || name !== filename || version !== release.version)
    return unavailable();

  let handle: FileHandle | undefined;
  try {
    handle = await open(join(root, name), "r");
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== release.bytes) return unavailable();
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({autoClose:false})) hash.update(chunk);
    if (hash.digest("hex") !== release.sha256) return unavailable();
    const headers = {
      "Cache-Control": "private, no-store",
      "Content-Type": platform === "android" ? "application/vnd.android.package-archive" : "application/octet-stream",
      "Content-Length": String(stat.size),
      "Content-Disposition": 'attachment; filename="' + name + '"',
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    };
    if (request.method === "HEAD") return new Response(null, {headers});
    const stream = handle.createReadStream({ start: 0, autoClose: true });
    const response = new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {headers});
    handle = undefined; // the response stream owns the verified file descriptor
    return response;
  } catch {
    return unavailable();
  } finally {
    await handle?.close();
  }
}

export const HEAD = GET;
