import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PdfLink } from "@/components/document-link";
import { Explorer } from "./explorer";
export const metadata = { title: "Webhook developer guide · ezPos" };
export default function Guide() {
  const files = [
    "node.mjs",
    "express.mjs",
    "next.mjs",
    "receiver.php",
    "laravel.php",
    "receiver.py",
    "worker.mjs",
  ];
  const code = Object.fromEntries(
    files.map((file) => [
      file,
      readFileSync(join(process.cwd(), "public", "webhooks", file + ".txt"), "utf8"),
    ]),
  );
  return (
    <main className="mx-auto max-w-4xl space-y-6 px-5 py-12 leading-7 text-slate-800 [overflow-wrap:anywhere]">
      <a className="text-indigo-700 underline" href="/developers">
        Storefront API
      </a>
      <h1 className="text-3xl font-semibold tracking-tight">Receive ezPos webhooks</h1>
      <p>
        Use the Storefront API to request data or place an order. Webhooks tell your server what changed.
        The WooCommerce connector handles its own imports and exports.
      </p>
      <PdfLink slug="webhooks" label="Download webhooks PDF" className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-indigo-700 px-4 text-sm font-semibold text-white hover:bg-indigo-800" />
      <nav className="flex flex-wrap gap-4 text-indigo-700 underline">
        {["signatures", "testing", "events", "examples", "retries", "troubleshooting"].map((k) => (
          <a className="capitalize" href={"#" + k} key={k}>
            {k}
          </a>
        ))}
      </nav>
      <ol className="list-decimal space-y-2 pl-5">
        <li>
          Deploy a private receiver behind public HTTPS. Keep keys on your server. Set a 1 MB body limit
          and use a persistent inbox outside the public directory.
        </li>
        <li>
          In{" "}
          <a className="underline" href="/account/webhooks">
            Account → Webhooks
          </a>{" "}
          add an endpoint. Choose the narrowest store or branch and event list. Test endpoints receive
          samples only. Live endpoints start with samples until activated.
        </li>
        <li>
          Save the one-time secret as EZPOS_SECRET. Set EZPOS_DB to a private SQLite file for this
          starter. Use a shared persistent database for multiple instances.
        </li>
        <li>
          Send a test, check the confirmation below, then activate. Verify changes using the API before
          acting on out-of-order inventory or payment notifications.
        </li>
      </ol>
      <h2 id="signatures" className="text-xl font-semibold">
        Verify every request
      </h2>
      <p>
        Reject timestamps outside five minutes. Compare X-Ezpos-Signature-V2 in constant time against v2=
        plus lowercase hex HMAC-SHA256 of the exact X-Ezpos-Sent-At string, one period and the original
        request bytes. Authenticate before parsing. Legacy X-Ezpos-Signature covers only the body.
      </p>
      <p id="testing">
        On a signed test, return 204 and X-Ezpos-Confirmation containing hex HMAC-SHA256 of the exact
        X-Ezpos-Attempt-Id using the same key. Skip all business actions. For rotation, check
        X-Ezpos-Signature-Next first with the staged key and confirm with that key. After promotion
        verify V2 with the new key. X-Ezpos-Signature-Previous is available during overlap. Replace
        EZPOS_SECRET, remove EZPOS_NEXT and retire the old key. The Node helper handles overlap. Adapt
        the other examples before rotating.
      </p>
      <Explorer code={code} />
      <h2 id="retries" className="text-xl font-semibold">
        Retries and ordering
      </h2>
      <p>
        Return 2xx within ten seconds of accepting each event into durable storage. Run worker.mjs
        separately to drain that inbox. Return 503 if storage fails. Four retries become eligible after
        30, 60, 120 and 240 seconds. A 429 or 503 can request a longer delay up to one hour. Replays
        retain the signed event ID. Record it once, scoped to the merchant. Expect duplicates and
        out-of-order events. Use resourceVersion where available or reload the resource. Never create a
        sale in response to its notification.
      </p>
      <h2 id="troubleshooting" className="text-xl font-semibold">
        Troubleshooting
      </h2>
      <p>
        401 usually means the body changed or the key is wrong. Check clock synchronization. For 403 or
        404 check your route, firewall and HTTPS certificate. Redirects are refused. For 429 or 5xx check
        capacity and the next retry. If verification stays pending, check the signed confirmation
        response and send another sample. Review attempts before replaying failed events.
      </p>
    </main>
  );
}
