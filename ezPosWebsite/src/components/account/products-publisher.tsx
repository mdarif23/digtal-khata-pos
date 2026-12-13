"use client";
import { useEffect, useState } from "react";
import { catalogRequest, updateStorefront } from "@/lib/api/online-store";
import { useStoreWorkspace } from "./store-shell";
import { useBn } from "../locale";

type Meta = {
  description?: string;
  collection?: string;
  related?: number[];
  hideSoldOut?: boolean;
  start?: string | null;
  end?: string | null;
};
type Patch = {
  published?: boolean;
  featured?: boolean;
  seoTitle?: string | null;
  seoDescription?: string | null;
  sortOrder?: number;
  merchandising?: Meta;
};
type Change = { id: number; patch: Patch };
type Row = Patch & {
  id: number;
  name: string;
  images: number;
  pixels: number | null;
  variants: {
    sku: string;
    id: number;
    price: number;
    branches: { name: string; physical: number; held: number }[];
    offer?: { price: number; stock: number; reason?: string; source: string };
  }[];
};
type Page = { rows: Row[]; total: number; categories: { id: number; name: string }[] };
const input = "rounded-md border border-slate-300 px-3 py-2 text-sm max-w-full";
const action = "rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50";
const dateValue = (iso?: string | null) =>
  iso
    ? new Date(Date.parse(iso) - new Date(iso).getTimezoneOffset() * 60000).toISOString().slice(0, 16)
    : "";

export function ProductsPublisher() {
  const { store, refresh } = useStoreWorkspace();
  const bn = useBn();
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Page>();
  const [chosen, choose] = useState<number[]>([]);
  const [draft, plan] = useState<Change[]>([]);
  const [results, report] = useState<{ id: number; error?: string }[]>([]);
  const [busy, lock] = useState(false);
  const [promotions, show] = useState<Record<number, string>>({});
  const [message, say] = useState("");
  const [version, reload] = useState(0);
  const query = new URLSearchParams(Object.entries(filters).filter(([, v]) => v)).toString();
  const request = <T,>(q: string, items?: Change[]) =>
    catalogRequest<T>(store.businessId, store.id, q, items);
  useEffect(() => {
    function focus() {
      const id = location.hash.match(/^#product-(\d+)$/)?.[1];
      if (id) {
        setFilters({ focus: id });
        setPage(1);
        choose([]);
      }
    }
    focus();
    window.addEventListener("hashchange", focus);
    return () => window.removeEventListener("hashchange", focus);
  }, []);
  useEffect(() => {
    let current = true;
    const timer = setTimeout(async () => {
      const r = await catalogRequest<Page>(store.businessId, store.id, query + "&page=" + page);
      if (!current) return;
      if (!r.ok || !r.data) {
        say(r.message);
        setData(undefined);
        return;
      }
      setData(r.data);
      if (filters.focus)
        requestAnimationFrame(() =>
          document.getElementById("product-" + filters.focus)?.scrollIntoView({ block: "center" }),
        );
    }, 200);
    return () => {
      clearTimeout(timer);
      current = false;
    };
  }, [store.id, store.businessId, page, query, version, filters.focus]);
  function filter(key: string, value: string) {
    setFilters({ ...filters, focus: "", [key]: value });
    setPage(1);
    choose([]);
    plan([]);
    report([]);
    say("");
    setData(undefined);
  }
  function stage(changes: Change[]) {
    plan(changes);
    report([]);
    say("");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  async function apply() {
    lock(true);
    const done: { id: number; error?: string }[] = [];
    const retry: Change[] = [];
    try {
      for (let i = 0; i < draft.length; i += 100) {
        const batch = draft.slice(i, i + 100);
        const response = await request<typeof done>("", batch);
        const byId = new Map(response.data?.map((v) => [v.id, v]));
        for (const item of batch) {
          const result = byId.get(item.id) ?? { id: item.id, error: response.message };
          done.push(result);
          if (result.error) retry.push(item);
        }
        say(done.length + " / " + draft.length);
      }
      report(done);
      plan(retry);
      choose(retry.map((v) => v.id));
      setPage(1);
      reload((n) => n + 1);
      await refresh();
    } finally {
      lock(false);
    }
  }
  async function exportRows() {
    lock(true);
    try {
      const items: Change[] = [];
      for (let i = 1; ; i++) {
        const r = await request<Page>(query + "&mode=export&size=100&page=" + i);
        if (!r.ok || !r.data || (!r.data.rows.length && r.data.total > items.length)) throw Error();
        for (const { id, published, featured, sortOrder, seoTitle, seoDescription, merchandising } of r
          .data.rows)
          items.push({
            id,
            patch: { published, featured, sortOrder, seoTitle, seoDescription, merchandising },
          });
        if (items.length >= r.data.total) break;
      }
      if (new Set(items.map((v) => v.id)).size !== items.length) throw Error();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(
        new Blob([JSON.stringify({ businessId: store.businessId, storeId: store.id, items }, null, 2)], {
          type: "application/json",
        }),
      );
      a.download = "store-" + store.id + ".json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch {
      say("Export failed. Refresh and retry.");
    } finally {
      lock(false);
    }
  }
  const controls = [
    ["category", "Category", ...(data?.categories ?? []).map((c) => [String(c.id), c.name])],
    ["status", "Visibility", ["published", "Published"], ["hidden", "Hidden"]],
    ["availability", "Checkout", ["available", "Available"], ["unavailable", "Unavailable"]],
    ["completeness", "Listing", ["complete", "Complete"], ["incomplete", "Incomplete"]],
  ] as [string, string, ...string[][]][];
  return (
    <fieldset disabled={busy} className="min-w-0 space-y-4 text-sm text-slate-800">
      <h2 className="text-lg font-semibold">
        {bn ? "স্টোরের পণ্য" : "Store products"} · {data?.total ?? "…"}{" "}
      </h2>
      <p>
        {bn
          ? "প্রকাশ ও পণ্যের তথ্য সঙ্গে সঙ্গে পরিবর্তিত হয়।"
          : "Catalog changes apply immediately. A complete listing needs a description, product image and active priced variant."}
      </p>
      {store.access?.manage && (
        <label className="block rounded-lg border p-3">
          <input
            type="checkbox"
            checked={!!store.serialSalesEnabled}
            onChange={async (e) => {
              lock(true);
              const r = await updateStorefront(store.businessId, store.id, {
                serialSalesEnabled: e.target.checked,
              });
              if (r.ok) {
                await refresh();
                reload((n) => n + 1);
              } else say(r.message);
              lock(false);
            }}
          />{" "}
          Allow serial items · COD or cash pickup only. Scan each unit before confirmation or collection.
          Requires packing permission.
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        <input
          className={input}
          placeholder={bn ? "নাম বা SKU" : "Name or SKU"}
          aria-label="Search catalog"
          value={filters.search ?? ""}
          onChange={(e) => filter("search", e.target.value)}
        />
        {controls.map(([key, label, ...options]) => (
          <select
            className={input}
            key={key}
            aria-label={label}
            value={filters[key] ?? ""}
            onChange={(e) => filter(key, e.target.value)}
          >
            <option value="">{label} · All</option>
            {options.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        ))}
        <button
          onClick={() => {
            filter("focus", "");
            setFilters({});
            history.replaceState(history.state, "", location.pathname);
          }}
        >
          Reset
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button
          disabled={!data?.total}
          className="underline"
          onClick={async () => {
            lock(true);
            const r = await request<number[]>(query + "&mode=ids");
            if (r.ok && r.data) choose(r.data);
            else say(r.message);
            lock(false);
          }}
        >
          Select all matching
        </button>
        <button onClick={() => choose([])}>Clear ({chosen.length})</button>
        {[true, false].map((on) => (
          <button
            key={String(on)}
            className={action}
            disabled={!chosen.length}
            onClick={() => stage(chosen.map((id) => ({ id, patch: { published: on } })))}
          >
            {on ? "Publish" : "Hide"}
          </button>
        ))}
        <button className="underline" onClick={exportRows}>
          Export matching JSON
        </button>
        <label className="cursor-pointer underline">
          Import JSON
          <input
            className="sr-only"
            type="file"
            accept=".json"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              try {
                const v = JSON.parse(await file.text());
                if (
                  v.businessId !== store.businessId ||
                  v.storeId !== store.id ||
                  !Array.isArray(v.items) ||
                  !v.items.length ||
                  !v.items.every(
                    (i: Change) =>
                      Number.isSafeInteger(i?.id) && i.id > 0 && i.patch && typeof i.patch === "object",
                  ) ||
                  new Set(v.items.map((i: Change) => i.id)).size !== v.items.length
                )
                  throw Error();
                stage(v.items);
              } catch {
                say("Use a valid export from this store with unique product IDs.");
              }
            }}
          />
        </label>
      </div>
      {!!draft.length && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 space-y-2">
          <p>
            Review {draft.length} changes · Publish{" "}
            {draft.filter((c) => c.patch.published === true).length} · Hide{" "}
            {draft.filter((c) => c.patch.published === false).length} · Other attributes{" "}
            {draft.filter((c) => Object.keys(c.patch).some((k) => k !== "published")).length}
          </p>
          <details>
            <summary>Review values</summary>
            <pre className="max-h-56 overflow-auto whitespace-pre-wrap">
              {JSON.stringify(draft, null, 2)}
            </pre>
          </details>
          <button className={action} onClick={apply}>
            {results.length ? "Retry failures" : "Apply changes"}
          </button>{" "}
          <button onClick={() => plan([])}>Cancel</button>
        </div>
      )}
      <p role="status">{message}</p>
      {!!results.length && (
        <details open={!!draft.length}>
          <summary>
            {results.length - draft.length} saved · {draft.length} failed
          </summary>
          <div className="max-h-48 overflow-auto">
            {results.map((r) => (
              <p key={r.id}>
                #{r.id} · {r.error || "Saved"}
              </p>
            ))}
          </div>
        </details>
      )}
      {data?.rows.map((r) => (
        <article
          className="space-y-2 rounded-xl border bg-white p-4"
          id={"product-" + r.id}
          key={r.id + "-" + version}
        >
          <label className="flex items-center gap-3 font-semibold">
            <input
              type="checkbox"
              checked={chosen.includes(r.id)}
              onChange={(e) =>
                choose(e.target.checked ? [...chosen, r.id] : chosen.filter((i) => i !== r.id))
              }
            />
            {r.name} · #{r.id} · {r.published ? "Published" : "Hidden"} {r.featured && "★"}
          </label>
          <p className="text-xs text-slate-600">
            {r.images
              ? r.pixels
                ? (r.pixels < 600 ? "Low resolution" : "Image ready") + " · " + r.pixels + "px"
                : "Check image resolution"
              : "Missing image"}{" "}
            · {r.variants.length || "Missing"} variants · {r.merchandising?.collection}
          </p>
          {r.variants.map((v) => (
            <details key={v.id}>
              <summary className="cursor-pointer">
                {v.sku} · POS ৳{v.price} · Online{" "}
                {v.offer ? "৳" + v.offer.price + " · " + v.offer.source : "—"} ·{" "}
                {v.offer ? (v.offer.reason ?? v.offer.stock + " available") : "Inactive variant"}
              </summary>
              {store.access?.marketing && (
                <div>
                  <button
                    className="underline"
                    onClick={async () => {
                      const r = await request<{ name: string; amount: number }[]>("promotion=" + v.id);
                      show({
                        ...promotions,
                        [v.id]: r.ok
                          ? r.data?.map((a) => a.name + " −৳" + a.amount).join(", ") || "None"
                          : r.message,
                      });
                    }}
                  >
                    Compare POS offers for one unit
                  </button>{" "}
                  {promotions[v.id]} · POS comparison only. Web price follows the online list.
                </div>
              )}
              {v.branches.map((l, i) => (
                <p key={i}>
                  {l.name} · {l.physical} physical · {l.held} reserved
                </p>
              ))}
            </details>
          ))}
          <details>
            <summary className="cursor-pointer text-indigo-700">Website attributes</summary>
            <form
              className="grid gap-3 py-3 sm:grid-cols-2"
              onSubmit={(e) => {
                e.preventDefault();
                const d = new FormData(e.currentTarget);
                const val = (k: string) => String(d.get(k) ?? "").trim();
                const time = (k: string) => (val(k) ? new Date(val(k)).toISOString() : null);
                stage([
                  {
                    id: r.id,
                    patch: {
                      seoTitle: val("seoTitle"),
                      seoDescription: val("seoDescription"),
                      sortOrder: Number(val("sortOrder")),
                      featured: d.has("featured"),
                      merchandising: {
                        description: val("description"),
                        collection: val("collection"),
                        related: val("related").split(",").filter(Boolean).map(Number),
                        hideSoldOut: d.has("hide"),
                        start: time("start"),
                        end: time("end"),
                      },
                    },
                  },
                ]);
              }}
            >
              <label className="sm:col-span-2">
                Store description
                <textarea
                  name="description"
                  className={input + " block w-full"}
                  defaultValue={r.merchandising?.description}
                  maxLength={5000}
                />
              </label>
              {(
                [
                  ["Collection", "collection", r.merchandising?.collection],
                  [
                    "Related product IDs, comma separated",
                    "related",
                    r.merchandising?.related?.join(","),
                  ],
                  ["SEO title", "seoTitle", r.seoTitle],
                  ["SEO description", "seoDescription", r.seoDescription],
                  ["Sort order", "sortOrder", r.sortOrder, "number"],
                  ["Visible from (local)", "start", dateValue(r.merchandising?.start), "datetime-local"],
                  ["Hide after (local)", "end", dateValue(r.merchandising?.end), "datetime-local"],
                ] as const
              ).map(([label, key, v, type]) => (
                <label key={key}>
                  {label}
                  <input
                    className={input + " block w-full"}
                    name={key}
                    defaultValue={v ?? ""}
                    type={type ?? "text"}
                  />
                </label>
              ))}
              <label>
                <input name="featured" type="checkbox" defaultChecked={r.featured} /> Featured
              </label>
              <label>
                <input name="hide" type="checkbox" defaultChecked={r.merchandising?.hideSoldOut} /> Hide
                when sold out
              </label>
              <button className={action}>Review changes</button>
            </form>
          </details>
        </article>
      ))}
      <div className="flex justify-between">
        <button disabled={page <= 1} onClick={() => setPage(page - 1)}>
          Previous
        </button>{" "}
        {page} / {Math.max(1, Math.ceil((data?.total ?? 0) / 25))}{" "}
        <button disabled={!data || page * 25 >= data.total} onClick={() => setPage(page + 1)}>
          Next
        </button>
      </div>
    </fieldset>
  );
}
