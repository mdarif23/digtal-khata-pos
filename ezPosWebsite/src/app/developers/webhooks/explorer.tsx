"use client";
import { useState } from "react";
import { catalog, exampleEnvelope, scopeFor } from "@/lib/webhook-catalog";
import { panel, input, action, primary } from "@/components/account/webhook-styles";
const scenarios: Record<string, number[]> = {
  "Successful delivery": [204],
  "Invalid signature": [401],
  Duplicate: [204, 204],
  Delayed: [408, 204],
  "Out of order": [204, 204],
  "Temporary failure": [503, 204],
  "Permanent failure": [500, 500, 500, 500, 500],
  "Automatic retry": [429, 204],
  "Manual replay": [500, 204],
  "Key rotation": [204, 204],
};
export function Explorer({ code }: { code: Record<string, string> }) {
  const [event, choose] = useState("order.created"),
    [scenario, simulate] = useState("Successful delivery"),
    [file, language] = useState("node.mjs"),
    [output, show] = useState(""),
    [copied, tell] = useState("");
  const body = JSON.stringify(exampleEnvelope(event), null, 2);
  async function run() {
    const enc = new TextEncoder(),
      sent = new Date().toISOString();
    const inbox = new Set<string>();
    const trace: string[] = [];
    let version = 0;
    for (const [i, status] of scenarios[scenario].entries()) {
      const key = await crypto.subtle.importKey(
        "raw",
        enc.encode("fictional-secret-" + (scenario === "Key rotation" ? i : 0)),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign", "verify"],
      );
      const v = scenario === "Out of order" ? 2 - i : 1;
      const raw = JSON.stringify({ ...JSON.parse(body), resourceVersion: v, id: "evt_demo_" + v });
      const bytes = enc.encode(sent + "." + raw);
      const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
      if (status === 401) sig[0] ^= 1;
      const valid = await crypto.subtle.verify("HMAC", key, sig, bytes);
      const outcome = !valid
        ? "Rejected signature"
        : status !== 204
          ? "Not stored"
          : inbox.has("evt_demo_" + v)
            ? "Duplicate ignored"
            : v < version
              ? "Stale version ignored"
              : "Sample accepted";
      if (valid && status === 204) {
        inbox.add("evt_demo_" + v);
        version = Math.max(v, version);
      }
      trace.push(
        "X-Ezpos-Sent-At " +
          sent +
          "\nX-Ezpos-Signature-V2 v2=" +
          Array.from(sig, (x) => x.toString(16).padStart(2, "0")).join("") +
          "\n" +
          raw +
          "\nHTTP " +
          status +
          " · " +
          outcome,
      );
    }
    show(trace.join("\n\n"));
  }
  const copy = (s: string) =>
    navigator.clipboard?.writeText(s).then(
      () => tell("Copied"),
      () => tell("Select the text to copy manually."),
    );
  return (
    <section id="events" className={panel + " space-y-4"}>
      <h2 className="text-xl font-semibold">Webhook explorer</h2>
      <p>
        Sandbox · fictional data only. This browser simulates receiver responses. No request goes to a
        merchant.
      </p>
      <select
        aria-label="Event"
        className={input}
        value={event}
        onChange={(e) => {
          choose(e.target.value);
          show("");
        }}
      >
        {catalog.map(([k, title]) => (
          <option key={k} value={k}>
            {k} · {title}
          </option>
        ))}
      </select>
      <p>
        Scope ·{" "}
        {scopeFor(event) === "business" ? "Entire business only" : "Business or eligible store / branch"}
      </p>
      <pre tabIndex={0} className="overflow-auto rounded-xl bg-slate-100 p-4 text-xs">
        {body}
      </pre>
      <div className="flex flex-wrap gap-2">
        <button className={action} onClick={() => copy(body)}>
          Copy payload
        </button>
        <select
          className={input}
          aria-label="Scenario"
          value={scenario}
          onChange={(e) => {
            simulate(e.target.value);
            show("");
          }}
        >
          {Object.keys(scenarios).map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
        <button className={primary} onClick={run}>
          Run simulation
        </button>
      </div>
      {output && (
        <pre
          tabIndex={0}
          role="status"
          className="overflow-auto whitespace-pre-wrap break-all bg-indigo-50 p-3 text-xs"
        >
          {output}
        </pre>
      )}
      <h2 id="examples" className="text-xl font-semibold">
        Receiver starters
      </h2>
      <p>
        Save the files together without the .txt extension. Run node node.mjs --serve with Node 22.13+ or
        python receiver.py on loopback port 8090. Express and Next.js use node.mjs. Laravel uses
        receiver.php. Run node worker.mjs after receiving live events. Replace its demonstration log with
        your idempotent business handler.
      </p>
      <div className="flex flex-wrap gap-2">
        <select
          className={input}
          aria-label="Receiver"
          value={file}
          onChange={(e) => language(e.target.value)}
        >
          {Object.keys(code).map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
        <button className={action} onClick={() => copy(code[file])}>
          Copy example
        </button>
        <a className={action} href={"/webhooks/" + file + ".txt"} download={file}>
          Download
        </a>
        <span role="status">{copied}</span>
      </div>
      <pre
        tabIndex={0}
        className="max-h-96 overflow-auto rounded-xl bg-slate-900 p-4 text-xs text-white"
      >
        {code[file]}
      </pre>
      <div className="flex flex-wrap gap-4">
        {["schema", "examples", "openapi", "asyncapi"].map((k) => (
          <a key={k} className="underline" href={"/webhooks/" + k + ".json"} download>
            {k}.json
          </a>
        ))}
      </div>
    </section>
  );
}
