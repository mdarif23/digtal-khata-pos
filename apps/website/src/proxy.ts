import { NextResponse, type NextRequest } from "next/server";
import { downloadPreview } from "./lib/download-preview";
export function proxy(req: NextRequest) {
  // Return the status before React can start streaming a 200 response.
  const download = /^\/download\/?$/.test(req.nextUrl.pathname);
  const previewHeaders = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" };
  if (download && !downloadPreview(req.headers.get("host"))) {
    return new NextResponse("Not found", { status: 404, headers: previewHeaders });
  }
  const lang = req.nextUrl.searchParams.get("lang");
  const selected = lang === "bn" || lang === "en";
  const headers = new Headers(req.headers);
  headers.set("x-ez-path", req.nextUrl.pathname);
  headers.set(
    "x-ez-language",
    selected
      ? lang
      : req.cookies.get("ez-language")?.value === "bn"
        ? "bn"
        : "en",
  );
  const res = NextResponse.next({ request: { headers } });
  if (download) {
    for (const [name, value] of Object.entries(previewHeaders)) res.headers.set(name, value);
  }
  if (selected && !req.headers.has("next-router-prefetch"))
    res.cookies.set("ez-language", lang, {
      sameSite: "lax",
      path: "/",
      maxAge: 31536000,
    });
  if (
    /^\/(account|dashboard|payment|onboarding|saas-admin|verify-email|reset-password|forgot-password|sign-in|sign-up)(\/|$)/.test(
      req.nextUrl.pathname,
    )
  )
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
  return res;
}
export const config = { matcher: ["/((?!_next/|api/|.*\\..*).*)"] };
