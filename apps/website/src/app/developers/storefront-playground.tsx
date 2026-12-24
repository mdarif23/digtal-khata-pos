"use client";
import { useState } from "react";

export function StorefrontPlayground() {
  const [qty, choose] = useState(2);
  const [held, reserve] = useState(0);
  const [step, show] = useState(0);
  const cart = {
    lines: [{ variantId: 1, quantity: qty }],
    customer: { name: "Demo buyer" },
    paymentMethod: "cod",
  };
  const total = qty * 250;
  const calls = [
    ["POST /quote", cart, { currency: "BDT", total, reserved: false, quoteToken: "SAMPLE_ONLY" }],
    [
      "POST /orders",
      { ...cart, reviewedTotal: total, quoteToken: "SAMPLE_ONLY" },
      { orderId: 1, total, status: "pending", duplicated: false },
    ],
    [
      "POST /orders",
      { ...cart, reviewedTotal: total, quoteToken: "SAMPLE_ONLY" },
      { orderId: 1, total, status: "pending", duplicated: true },
    ],
    ["GET /inventory?variantIds=1", null, { availability: { "1": 10 - (held || qty) } }],
    [
      "POST /orders",
      { ...cart, reviewedTotal: total, quoteToken: "SAMPLE_ONLY" },
      {
        status: 409,
        message: "This reference belongs to a different cart. The original stock hold is unchanged.",
      },
    ],
  ] as const;
  const [path, payload, result] = calls[step];
  const code = "rounded-xl bg-slate-950 text-slate-100 p-3 overflow-auto text-xs leading-5";
  return (
    <section className="mt-8 space-y-4 rounded-2xl border border-slate-200 bg-white p-5 text-sm text-slate-700 shadow-sm">
      <h2 className="text-lg font-semibold text-slate-950">Try a checkout</h2>
      <p>
        Offline preview with 10 sample notebooks. No credentials or network requests. Select each step to
        see how a retry protects stock.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <label>
          Quantity{" "}
          <select
            className="rounded-lg border p-2"
            value={qty}
            onChange={(e) => {
              choose(Number(e.target.value));
              show(0);
            }}
          >
            {Array.from({ length: 10 }, (_, i) => (
              <option key={i}>{i + 1}</option>
            ))}
          </select>
        </label>
        <strong>৳250 each · ৳{total} total</strong>
      </div>
      <div className="flex flex-wrap gap-2">
        {["1. Quote", "2. Order", "3. Retry", "4. Stock"].map((label, i) => (
          <button
            type="button"
            key={label}
            aria-pressed={step === i}
            onClick={() => show(held && qty !== held && (i === 1 || i === 2) ? 4 : i)}
            className={
              "rounded-lg border px-3 py-2 font-medium " +
              (step === i ? "bg-indigo-700 text-white" : "bg-white")
            }
          >
            {label}
          </button>
        ))}
      </div>
      <div aria-live="polite" className="space-y-2">
        <p className="break-all font-mono">{path}</p>
        {(step === 1 || step === 2 || step === 4) && (
          <p className="font-mono text-xs">Idempotency-Key: demo-order-01</p>
        )}
        {payload && <pre className={code}>{JSON.stringify(payload, null, 2)}</pre>}
        <p>Sample response · {held ? 10 - held : step === 0 ? 10 : 10 - qty} available</p>
        <pre className={code}>
          {JSON.stringify({ success: step !== 4, sandbox: true, data: result }, null, 2)}
        </pre>
      </div>
      <div className="space-y-3 rounded-lg border p-3">
        <h3 className="font-semibold">Simulate an order</h3>
        <p>
          Use the quantity above. Submit twice to retry, or change the quantity and reuse the reference
          to see a conflict.
        </p>
        <p role="status">
          Available · {10 - held} / 10 · Orders · {held ? 1 : 0}
          {held ? " · Reserved · " + held : ""}
        </p>
        <div className="flex flex-wrap gap-3">
          <button
            className="rounded-lg bg-indigo-700 px-3 py-2 text-white"
            onClick={() => {
              if (!held) {
                reserve(qty);
                show(1);
              } else show(held === qty ? 2 : 4);
            }}
          >
            {held ? "Retry demo-order-01" : "Submit demo order"}
          </button>
          <button
            className="rounded-lg border px-3 py-2"
            onClick={() => {
              reserve(0);
              show(0);
              choose(2);
            }}
          >
            Reset simulation
          </button>
        </div>
      </div>
      <div className="flex flex-wrap gap-4 font-medium text-indigo-700 underline">
        <a href="/ezpos-storefront.mjs" download>
          Node.js client
        </a>
        <a href="/ezpos-sandbox.postman_collection.json" download>
          Postman collection
        </a>
        <a href="/storefront.openapi.json" download>
          OpenAPI reference
        </a>
      </div>
    </section>
  );
}
