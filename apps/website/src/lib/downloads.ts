import { z } from "zod";
import { downloadPreview } from "./download-preview";

// Server-side only. Never build a release URL from a request header, query,
// uploaded filename or manifest URL. The delivery host is separately pinned.
const dnsOrigin = z.string().max(261)
  .regex(/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/)
  .refine(value => !/\.(?:local|localhost|internal|lan|home|onion|invalid)$/.test(value));
const release = z.strictObject({
  version: z.string().regex(/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/),
  bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const manifest = z.strictObject({
  schema: z.literal(1),
  siteOrigin: dnsOrigin,
  posOrigin: dnsOrigin,
  apiOrigin: dnsOrigin,
  windows: release,
  android: release,
});

function pair(origin: string, { windows, android }: z.infer<typeof manifest>) {
  return {
    windows: {
      ...windows,
      url: `${origin}/releases/windows/${windows.version}/ezPos-${windows.version}-x64.exe`,
    },
    android: {
      ...android,
      url: `${origin}/releases/android/${android.version}/ezPos-${android.version}-arm64.apk`,
    },
  };
}

export function downloadPage(host: string | null) {
  if (downloadPreview(host)) return { installers: null };
  if (process.env.EZPOS_PUBLIC_DOWNLOADS !== "1") return null;

  const origin = dnsOrigin.safeParse(process.env.EZPOS_DOWNLOAD_ORIGIN);
  const raw = process.env.EZPOS_DOWNLOAD_MANIFEST;
  if (!origin.success || !raw || raw.length > 4096) return null;
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return null;
  }
  const result = manifest.safeParse(input);
  if (!result.success) return null;
  const approved = result.data;
  if (
    approved.siteOrigin !== process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, "") ||
    approved.apiOrigin !== process.env.NEXT_PUBLIC_API_BASE_URL?.replace(/\/$/, "") ||
    approved.posOrigin !== process.env.NEXT_PUBLIC_POS_URL?.replace(/\/$/, "") ||
    host?.toLowerCase() !== new URL(approved.siteOrigin).host
  ) return null;
  return { installers: pair(origin.data, approved) };
}
