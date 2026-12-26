// Server-only opt-in for a loopback lab. No release URLs or binaries here.
export function downloadPreview(host: string | null) {
  return process.env.EZPOS_D03_PREVIEW === "1" &&
    /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host ?? "");
}
