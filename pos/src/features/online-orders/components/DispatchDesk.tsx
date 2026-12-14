import { useState } from "react";
import { Link } from "react-router";
import {
  serviceHistory,
  bookSteadfastOrderApi,
  recordParcel,
  reviewStatements,
  type Review,
  type StatementRow,
} from "../api/onlineOrders.api";
import type { OnlineOrderRow, OrderDetail } from "../types/onlineOrders.types";

function problem(e: unknown) {
  return (
    (e as { response?: { data?: { message?: string } } })?.response?.data?.message ??
    "Request failed. Review the order before retrying."
  );
}
const btn = "rounded border px-3 py-1 hover:bg-muted disabled:opacity-50";
export function ParcelEvidence({
  order,
  refresh,
  failed,
}: {
  order: OrderDetail;
  refresh: () => void;
  failed: boolean;
}) {
  const [kind, choose] = useState(
    order.fulfillmentStatus === "delivered" ? "collection_proof" : "rider_assigned",
  );
  const [busy, lock] = useState(false),
    [message, say] = useState("");
  return (
    <details className="rounded-lg border p-4 text-sm">
      <summary className="cursor-pointer font-medium">
        Rider, collection proof and parcel inspection
      </summary>
      <form
        className="mt-3 space-y-3"
        onSubmit={async (e) => {
          e.preventDefault();
          const form = e.currentTarget;
          const d = new FormData(form);
          lock(true);
          try {
            await recordParcel(order.id, {
              kind,
              note: d.get("note"),
              ...(kind === "parcel_inspected" && {
                fee: Number(d.get("fee")),
                lines: order.items.map((i) => ({
                  id: i.id,
                  received: Number(d.get("r" + i.id)),
                  damaged: Number(d.get("d" + i.id)),
                })),
              }),
            });
            refresh();
            say("Recorded in the order timeline.");
            form.reset();
            if (kind === "reattempt") choose("collection_proof");
          } catch (err) {
            say(problem(err));
          } finally {
            lock(false);
          }
        }}
      >
        <select
          className={btn}
          value={kind}
          onChange={(e) => {
            choose(e.target.value);
            say("");
          }}
        >
          {order.fulfillmentStatus !== "delivered" && (
            <option value="rider_assigned">Assign rider</option>
          )}
          <option value="collection_proof">Collection proof</option>
          {failed && <option value="reattempt">Retry manual delivery</option>}
          <option value="parcel_inspected">Record physical return</option>
        </select>
        <input
          required
          name="note"
          className="block w-full rounded border p-2"
          maxLength={100}
          minLength={3}
          placeholder={
            kind === "rider_assigned" ? "Rider name and reference" : "Evidence reference or reason"
          }
        />
        {kind === "parcel_inspected" && (
          <>
            <p>
              Inspection only. Use the existing return or exchange workflow to approve disposition,
              inventory and refund.
            </p>
            {order.items.map((i) => (
              <div key={i.id} className="flex flex-wrap gap-3">
                {i.productName} × {i.quantity}
                <label>
                  Received{" "}
                  <input
                    required
                    className="w-16 rounded border"
                    type="number"
                    name={"r" + i.id}
                    min={0}
                    max={i.quantity}
                    defaultValue={0}
                  />
                </label>
                <label>
                  Damaged{" "}
                  <input
                    required
                    className="w-16 rounded border"
                    type="number"
                    name={"d" + i.id}
                    min={0}
                    max={i.quantity}
                    defaultValue={0}
                  />
                </label>
              </div>
            ))}
            <label>
              Return fee ৳{" "}
              <input
                className="w-24 border"
                name="fee"
                type="number"
                step=".01"
                min={0}
                defaultValue={0}
              />
            </label>
          </>
        )}
        <button disabled={busy} className={btn}>
          Record event
        </button>
        <p role="status">{message}</p>
      </form>
    </details>
  );
}

function Table({ rows }: { rows: StatementRow[] }) {
  if (!rows.length) return <p>No rows.</p>;
  const keys = Object.keys(rows[0]!);
  return (
    <div className="max-w-full overflow-auto">
      <table className="text-left text-xs">
        <thead>
          <tr>
            {keys.map((k) => (
              <th key={k} className="p-2">
                {k.replaceAll("_", " ")}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr className="border-t" key={i}>
              {keys.map((k) => (
                <td className="whitespace-nowrap p-2" key={k}>
                  {r[k] ?? "—"}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
export function DispatchDesk({
  orders,
  finance,
  ship,
  refresh,
}: {
  orders: OnlineOrderRow[];
  finance: boolean;
  ship: boolean;
  refresh: () => void;
}) {
  const [selected, set] = useState<number[]>([]),
    [busy, lock] = useState(false),
    [status, say] = useState(""),
    [review, show] = useState<Review>(),
    [queue, filter] = useState("");
  const available = orders.filter((o) => o.fulfillmentStatus === "ready_to_ship" && !o.pickupExpiresAt);
  const ids = available.filter((o) => selected.includes(o.id)).map((o) => o.id);
  async function load(file?: File) {
    lock(true);
    try {
      const rows = file ? JSON.parse(await file.text()) : undefined;
      if (file && !Array.isArray(rows)) throw new Error();
      const next = await reviewStatements(rows);
      show(next);
      say(
        file
          ? next.outcomes.length +
              " rows reviewed, " +
              next.outcomes.filter((o) => o.state === "duplicate").length +
              " duplicates excluded."
          : "Review refreshed.",
      );
    } catch (e) {
      say(problem(e));
    } finally {
      lock(false);
    }
  }
  if (!ship && !finance) return null;
  const rows = review?.parcels.filter((r) => !queue || r.state === queue) ?? [];
  return (
    <details className="min-w-0 rounded-lg border p-4 text-sm">
      <summary className="cursor-pointer font-medium">Dispatch and courier statements</summary>
      <div className="mt-4 space-y-3">
        {ship && (
          <>
            <p>Ready parcels on this page · Steadfast</p>
            <div className="flex flex-wrap gap-3">
              {available.map((o) => (
                <label key={o.id}>
                  <input
                    disabled={busy}
                    type="checkbox"
                    checked={ids.includes(o.id)}
                    onChange={(e) =>
                      set(e.target.checked ? [...ids, o.id] : ids.filter((n) => n !== o.id))
                    }
                  />{" "}
                  {o.invoiceNumber}
                </label>
              ))}
            </div>
            <button
              className={btn}
              disabled={busy || !ids.length}
              onClick={async () => {
                lock(true);
                const failed: number[] = [],
                  results: string[] = [];
                try {
                  for (const id of ids) {
                    const name = orders.find((o) => o.id === id)?.invoiceNumber;
                    try {
                      await bookSteadfastOrderApi(id);
                      results.push(name + " booked");
                    } catch (e) {
                      failed.push(id);
                      results.push(name + " · " + problem(e));
                    }
                    say(results.join("\n"));
                  }
                  set(failed);
                  refresh();
                } finally {
                  lock(false);
                }
              }}
            >
              Book {ids.length} selected
            </button>
            <p>Only failed parcels remain selected. Refresh uncertain bookings before retrying.</p>
          </>
        )}
        {finance && (
          <>
            <nav className="flex flex-wrap gap-4 underline">
              <Link to="/finance/steadfast-payouts">Steadfast payouts and reversals</Link>
              <Link to="/finance/steadfast-cod-refunds">COD refund follow-up</Link>
              <Link to="/finance/sslcommerz-payouts">SSLCommerz matching</Link>
            </nav>
            <p>
              Manual courier statements · Evidence only. Import a JSON array with one row per invoice.
              Enter amounts in taka. Use Finance to post money.
            </p>
            <pre className="overflow-auto rounded bg-muted p-2">
              {JSON.stringify([
                {
                  provider: "Manual",
                  reference: "ST-1",
                  invoice: "INV-1",
                  collected: 50000,
                  charges: 3000,
                  returned: 0,
                  paid: 40000,
                  evidence: "Bank reference",
                },
              ])}
            </pre>
            <button disabled={busy} className={btn} onClick={() => void load()}>
              Review statements
            </button>
            <label className="ml-3">
              Import{" "}
              <input
                type="file"
                accept=".json"
                disabled={busy}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void load(f);
                  e.target.value = "";
                }}
              />
            </label>
            {review && (
              <>
                <h3 className="font-medium">Matched totals by statement</h3>
                <Table rows={review.totals} />
                <select
                  aria-label="Parcel queue"
                  value={queue}
                  onChange={(e) => filter(e.target.value)}
                  className={btn}
                >
                  <option value="">All parcels</option>
                  {["matched", "unmatched", "duplicate", "disputed"].map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </select>
                <button
                  className={btn}
                  onClick={() => {
                    const a = document.createElement("a");
                    a.href = URL.createObjectURL(
                      new Blob([JSON.stringify(rows)], { type: "application/json" }),
                    );
                    a.download = "parcel-review.json";
                    a.click();
                    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
                  }}
                >
                  Export view
                </button>
                <Table rows={rows} />
              </>
            )}
          </>
        )}
        <p role="status" className="whitespace-pre-line">
          {status}
        </p>
      </div>
    </details>
  );
}
export function ServiceUpdates({ id }: { id: number }) {
  const [rows, setRows] = useState<StatementRow[]>(),
    [err, error] = useState("");
  async function load() {
    try {
      setRows(await serviceHistory(id));
      error("");
    } catch (e) {
      error(problem(e));
    }
  }
  return (
    <details
      className="rounded-lg border p-3 text-sm"
      onToggle={(e) => {
        if (e.currentTarget.open) void load();
      }}
    >
      <summary className="cursor-pointer">Customer service messages</summary>
      <button className={btn} onClick={() => void load()}>
        Refresh status
      </button>
      {err || (rows ? <Table rows={rows} /> : "Loading…")}
    </details>
  );
}
