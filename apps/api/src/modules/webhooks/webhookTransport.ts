import { lookup } from "node:dns/promises";
import { request as secure } from "node:https";
import { request as local } from "node:http";
import { isPrivateIPv4, isPrivateIPv6 } from "../../utils/validateStoreUrl.js";
import { isIP } from "node:net";
import { BadRequestError } from "../../utils/handleError.js";

export async function destination(raw: string, creating = false) {
  const url = new URL(raw);
  const test =
    process.env.NODE_ENV !== "production" &&
    process.env.INTEGRATION_TESTS === "1" &&
    ["127.0.0.1", "localhost"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(test && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.hash ||
    (creating && url.search)
  )
    throw new BadRequestError("Use a public HTTPS address without login, query or fragment.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      lookup(host, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("DNS timeout")), 3000);
      }),
    ]);
    if (
      !addresses.length ||
      (!test &&
        addresses.some((a) =>
          a.family === 4
            ? isPrivateIPv4(a.address)
            : !/^[23][0-9a-f]{3}:/i.test(a.address) || isPrivateIPv6(a.address),
        ))
    )
      throw Error();
    return { url, ip: addresses[0]!, host };
  } catch {
    throw new BadRequestError("Choose a reachable public HTTPS address.");
  } finally {
    clearTimeout(timer);
  }
}
export async function sendSigned(raw: string, body: string, headers: Record<string, string>) {
  const { url, ip, host } = await destination(raw);
  return new Promise<{ status: number; retry?: string | undefined; confirmation?: string | undefined }>(
    (resolve, reject) => {
      const request = url.protocol === "https:" ? secure : local;
      // Use the validated address on the socket and original hostname for TLS identity.
      const req = request(
        {
          hostname: ip.address,
          port: url.port || undefined,
          path: url.pathname + url.search,
          method: "POST",
          agent: false,
          ...(isIP(host) ? {} : { servername: host }),
          headers: { ...headers, Host: url.host, "Content-Length": String(Buffer.byteLength(body)) },
          maxHeaderSize: 16384,
          signal: AbortSignal.timeout(10000),
        },
        (res) => {
          const confirmation = res.headers["x-ezpos-confirmation"];
          resolve({
            status: res.statusCode ?? 0,
            retry: res.headers["retry-after"],
            confirmation: typeof confirmation === "string" ? confirmation : undefined,
          });
          res.destroy();
        },
      );
      req.on("error", reject);
      req.end(body);
    },
  );
}
