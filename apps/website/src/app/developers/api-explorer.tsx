"use client";
import { useState } from "react";
import { endpoints, languages, snippet } from "./examples";

export function ApiExplorer() {
  const [selected, pick] = useState(0),
    [lang, language] = useState<(typeof languages)[number]>("Node.js");
  const [id, change] = useState("1"),
    [copied, status] = useState("");
  const api = endpoints[selected];
  const needsId = api.path.includes("{") || api.path.endsWith("/inventory");
  const valid = !needsId || (/^[1-9]\d*$/.test(id) && Number(id) <= 2147483647);
  const code = valid ? snippet(api, lang, Number(id)) : "";
  const field = "mt-1 block w-full rounded-lg border border-slate-300 bg-white p-2.5 text-sm";
  return (
    <section
      id="explorer"
      className="mt-8 min-w-0 space-y-4 rounded-2xl border border-slate-200 bg-white p-5 text-sm leading-6 shadow-sm"
    >
      <h2 className="text-lg font-semibold text-slate-950">API explorer</h2>
      <p>
        Build a server request from {endpoints.length} endpoints. This preview never sends requests or
        asks for credentials.
      </p>
      <label className="block font-medium">
        Endpoint
        <select
          value={selected}
          className={field}
          onChange={(e) => {
            pick(Number(e.target.value));
            status("");
            change("1");
          }}
        >
          {endpoints.map((op, i) => (
            <option value={i} key={op.path}>
              {op.method} {op.path.replace("/api/", "").replace("/storefront/", " /")}
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <strong>{api.title}</strong>
        <code className="rounded bg-indigo-50 px-2 text-indigo-900">{api.scope}</code>
      </div>
      <p>{api.description}</p>
      {!!api.query.length && <p>Query parameters · {api.query.join(", ")}</p>}
      {needsId && (
        <label className="block">
          {api.path.match(/\{(\w+)\}/)?.[1] ?? "Variant ID"}
          <input
            className={field}
            value={id}
            inputMode="numeric"
            onChange={(e) => {
              change(e.target.value);
              status("");
            }}
            aria-invalid={!valid}
          />
        </label>
      )}
      <p className="rounded-lg bg-amber-50 p-3 text-amber-950">
        {api.staging
          ? "Requires an isolated staging business. The environment placeholder blocks execution. Only use live mode on a test business with synthetic records."
          : "Use a sandbox key. Keep EZPOS_SECRET_KEY and EZPOS_API_URL in server configuration."}
        {api.idempotent && " Use one unique reference per operation and keep it unchanged on retries."}
        {JSON.stringify(api.body ?? {}).includes("REPLACE_WITH_QUOTE_TOKEN") &&
          " Replace the token and reviewed total with values from the matching quote."}
      </p>
      <div className="flex flex-wrap gap-2">
        {languages.map((l) => (
          <button
            key={l}
            aria-pressed={lang === l}
            onClick={() => {
              language(l);
              status("");
            }}
            className="rounded-lg border px-3 py-2 aria-pressed:bg-indigo-700 aria-pressed:text-white"
          >
            {l}
          </button>
        ))}
      </div>
      {valid ? (
        <>
          <pre
            tabIndex={0}
            className="max-h-96 max-w-full overflow-auto rounded-xl bg-slate-950 p-4 text-xs leading-5 text-slate-100"
          >
            <code>{code}</code>
          </pre>
          <button
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(code);
                status("Copied");
              } catch {
                status("Select the code above and copy it manually.");
              }
            }}
            className="rounded-lg bg-indigo-700 px-4 py-2 font-semibold text-white"
          >
            Copy {lang}
          </button>{" "}
          <span role="status">{copied}</span>
        </>
      ) : (
        <p role="alert">Enter a positive numeric ID up to 2147483647.</p>
      )}
      <details>
        <summary className="cursor-pointer font-semibold">
          Response codes · {api.statuses.join(", ")}
        </summary>
        <p>
          For a 409, verify the quote, availability and original order reference. For a 429, wait for
          Retry-After and use the same request identity.
        </p>
      </details>
      <a className="block text-indigo-700 underline" href="/account/webhooks">
        Send a test webhook and inspect delivery history
      </a>
    </section>
  );
}
