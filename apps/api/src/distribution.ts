import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RequestHandler } from "express";

// The repository uses apps/web-pos. The installed service keeps its pos sibling.
export function posDistribution(cwd: string, configured?: string) {
  if (configured) return resolve(cwd, configured);
  const workspace = basename(cwd) === "api" && basename(dirname(cwd)) === "apps";
  return resolve(cwd, workspace ? "../web-pos/dist" : "../pos/dist");
}

// The bridge builder publishes to the package root. Older installations
// may instead carry the ZIP in dist/public/downloads alongside the build.
export function bridgeDownloads(appUrl: string): RequestHandler {
  const root = fileURLToPath(new URL("../", appUrl));
  const folder = (dir: string) => join(dir, "public", "downloads");
  const local = folder(root);
  const primary = basename(root) === "dist" ? folder(dirname(root)) : local;
  const zip = "ezpos-bridge-win64.zip";
  return (req, res, next) => {
    if (req.path !== "/" + zip || (req.method !== "GET" && req.method !== "HEAD")) return next();
    if (process.env.EZPOS_CUSTOMER_BRIDGE !== undefined && process.env.EZPOS_CUSTOMER_BRIDGE !== "1")
      return next();
    const send = (dir: string): void => {
      res.sendFile(zip, { root: dir, headers: { "Cache-Control": "no-cache" } }, (err) => {
        if (!err) return;
        if ("code" in err && err.code === "ENOENT" && !res.headersSent) {
          if (dir !== local) return send(local);
          return next();
        }
        next(err);
      });
    };
    send(primary);
  };
}
