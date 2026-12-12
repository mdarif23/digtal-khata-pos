import { useEffect, useState } from "react";
import api from "@/api/axios";
import { MediaImage } from "./MediaImage";
import { getErrorMessage } from "@/utils/getErrorMessage";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";

type Asset = {
  id: string;
  filename: string;
  bytes: number;
  mime: string;
  original_bytes: number;
  width: number;
  height: number;
  state: string;
  created_at: string;
  publicUrl: string | null;
  uses: {
    product: string;
    variant?: string;
    option?: string;
    visible: boolean;
  }[];
};
export type Library = {
  items: Asset[];
  total: number;
  used: number;
  limits: {
    editing: boolean;
    library: boolean;
    file: number;
    product: number;
    variant: number;
    batch: number;
    quota: number | null;
  };
};
export const action =
  "rounded-md border bg-background px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50";
export const filePath = (id: string, size = "medium") =>
  "/media/file/" + id + "/" + size;
export const mb = (n: number) => (n / 1048576).toFixed(2) + " MB";
export function MediaLibrary({
  close,
  choose,
  refresh,
  products,
}: {
  close: () => void;
  choose: (ids: string[], product: number) => void;
  refresh: () => void;
  products?: { id: number; name: string }[];
}) {
  const [product, target] = useState(0);
  const [query, setQuery] = useState({
    page: 1,
    q: "",
    usage: "all",
    mime: "",
    since: "",
    min: "",
    sort: "recent",
  });
  const [result, setResult] = useState<Library>();
  const [selected, select] = useState<string[]>([]);
  const [list, setList] = useState(false);
  const [preview, show] = useState<Asset>();
  const [error, fail] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    const timer = setTimeout(() => {
      fail("");
      api
        .get<Library>("/media", {
          params: {
            ...query,
            since: query.since || undefined,
            min: Number(query.min) * 1024,
          },
          signal: abort.signal,
        })
        .then((r) => setResult(r.data))
        .catch((e) => {
          if (!abort.signal.aborted) fail(getErrorMessage(e));
        });
    }, 200);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [query]);
  const field = (name: keyof typeof query) => ({
    className: action,
    value: query[name],
    onChange: (e: { target: { value: string } }) =>
      setQuery({ ...query, page: 1, [name]: e.target.value }),
  });
  async function remove() {
    if (
      query.usage !== "trash" &&
      !confirm(
        "Move selected unused files to trash? Files will be purged in seven days.",
      )
    )
      return;
    try {
      await api.post(
        query.usage === "trash" ? "/media/restore" : "/media/remove",
        { ids: selected },
      );
      select([]);
      show(undefined);
      refresh();
      setQuery({ ...query, page: 1 });
    } catch (e) {
      fail(getErrorMessage(e));
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-4xl"
        onKeyDown={(e) => {
          if (e.key === "Enter" && e.target instanceof HTMLInputElement)
            e.preventDefault();
        }}
      >
        <DialogTitle>Media library</DialogTitle>
        {result && (
          <p className="text-xs text-muted-foreground">
            {result.total} matches · {mb(result.used)} stored{" "}
            {result.limits.quota ? "of " + mb(result.limits.quota) : ""}
          </p>
        )}
        <DialogDescription>
          Choose existing images or inspect their assignments. Upload new files
          from Product media.
        </DialogDescription>
        <div className="flex flex-wrap gap-2">
          <input
            {...field("q")}
            placeholder="File or product name"
            aria-label="Search media"
          />
          <select
            {...field("usage")}
            onChange={(e) => {
              select([]);
              show(undefined);
              field("usage").onChange(e);
            }}
            aria-label="Usage"
          >
            <option value="all">All usage</option>
            <option value="used">Used</option>
            <option value="unused">Unused</option>
            <option value="trash">Trash</option>
          </select>
          <select {...field("mime")} aria-label="Format">
            <option value="">All formats</option>
            {["jpeg", "png", "webp", "avif"].map((m) => (
              <option key={m} value={"image/" + m}>
                {m.toUpperCase()}
              </option>
            ))}
          </select>
          <input type="date" aria-label="Added since" {...field("since")} />
          <input
            type="number"
            min="0"
            placeholder="Min KB"
            aria-label="Minimum KB"
            {...field("min")}
            className={action + " w-28"}
          />
          <select {...field("sort")} aria-label="Sort by">
            <option value="recent">Newest</option>
            <option value="name">Name</option>
            <option value="size">Largest</option>
          </select>
          <button
            type="button"
            className={action}
            onClick={() => setList(!list)}
          >
            {list ? "Grid" : "List"}
          </button>
        </div>
        {error && (
          <p role="alert" className="text-red-600">
            {error}
          </p>
        )}
        {preview && (
          <div className="flex flex-wrap gap-4 rounded-lg bg-muted p-3 text-sm">
            <MediaImage
              src={preview.state === "ready" ? filePath(preview.id) : null}
              alt={preview.filename}
              className="size-36 object-contain"
            />
            <div className="min-w-0 break-words">
              <b>{preview.filename}</b>
              <p>
                {preview.width} × {preview.height} · {preview.mime} ·{" "}
                {preview.state}
              </p>
              <p>
                Original {mb(preview.original_bytes)} · Stored{" "}
                {mb(preview.bytes)} ·{" "}
                {new Date(preview.created_at).toLocaleDateString()}
              </p>
              {preview.uses.map((u, i) => (
                <p key={i}>
                  {u.product} {u.variant || u.option} ·{" "}
                  {u.visible ? "Storefront eligible" : "POS only"}
                </p>
              ))}
              {preview.publicUrl && (
                <button
                  type="button"
                  className={action}
                  onClick={() =>
                    navigator.clipboard
                      .writeText(preview.publicUrl!)
                      .catch(() => fail("Clipboard access denied."))
                  }
                >
                  Copy public URL
                </button>
              )}
            </div>
          </div>
        )}
        {!result ? (
          "Loading images…"
        ) : !result.items.length ? (
          "No matching images"
        ) : (
          <div
            className={
              list ? "space-y-2" : "grid grid-cols-2 gap-2 sm:grid-cols-4"
            }
          >
            {result.items.map((a) => (
              <div
                key={a.id}
                className={
                  "relative min-w-0 rounded-lg border p-2 " +
                  (selected.includes(a.id) ? "border-primary bg-primary/5" : "")
                }
              >
                <input
                  type="checkbox"
                  className="absolute left-3 top-3 size-5"
                  aria-label={"Select " + a.filename}
                  checked={selected.includes(a.id)}
                  onChange={(e) =>
                    select(
                      e.target.checked
                        ? [...selected, a.id]
                        : selected.filter((id) => id !== a.id),
                    )
                  }
                />
                <button
                  type="button"
                  className={
                    "w-full text-left text-xs " +
                    (list ? "flex items-center gap-3 pl-9" : "")
                  }
                  onClick={() => show(a)}
                >
                  <MediaImage
                    src={
                      a.state === "ready" ? filePath(a.id, "thumbnail") : null
                    }
                    alt=""
                    className={
                      (list ? "size-12" : "h-28 w-full") + " object-contain"
                    }
                  />
                  <span className="block truncate font-medium">
                    {a.filename}
                  </span>
                  <span>
                    {mb(a.bytes)} · {a.uses.length} assignments
                  </span>
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="sticky bottom-0 flex flex-wrap items-center gap-2 bg-background py-2">
          <button
            type="button"
            className={action}
            disabled={query.page === 1}
            onClick={() => setQuery({ ...query, page: query.page - 1 })}
          >
            Previous
          </button>
          {query.page}
          <button
            type="button"
            className={action}
            disabled={query.page * 24 >= (result?.total ?? 0)}
            onClick={() => setQuery({ ...query, page: query.page + 1 })}
          >
            Next
          </button>
          <button
            type="button"
            className={action + " ml-auto text-red-600"}
            disabled={!selected.length}
            onClick={remove}
          >
            {query.usage === "trash" ? "Restore" : "Delete unused"}
          </button>
          {products && (
            <select
              aria-label="Assign to product"
              className={action + " max-w-48"}
              value={product}
              onChange={(e) => target(Number(e.target.value))}
            >
              <option value={0}>Choose product</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="rounded-md bg-primary px-4 py-2 text-primary-foreground disabled:opacity-50"
            disabled={
              !selected.length ||
              query.usage === "trash" ||
              (!!products && !product)
            }
            onClick={() => choose(selected, product)}
          >
            {products ? "Review in editor" : "Add selected"} ({selected.length})
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
