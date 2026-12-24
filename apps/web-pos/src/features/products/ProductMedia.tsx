import { useEffect, useRef, useState } from "react";
import { useWatch, type UseFormReturn } from "react-hook-form";
import { CloudUpload, Images, Link2, Star } from "lucide-react";
import api from "@/api/axios";
import { getErrorMessage } from "@/utils/getErrorMessage";
import type { ProductTypeInput } from "./product.schema";
import { MediaImage } from "./MediaImage";
import { MediaEditor } from "./MediaEditor";
import {
  MediaLibrary,
  action,
  mb,
  filePath,
  type Library,
} from "./MediaLibrary";

type Item = NonNullable<ProductTypeInput["gallery"]>["items"][number];
type Task = {
  source: File | string;
  key: string;
  controller: AbortController;
  target: string;
  edited?: boolean;
  replace?: string | undefined;
  status: string;
  failed?: boolean;
};
const accept = "image/jpeg,image/png,image/webp,image/avif";
const normalize = (items: Item[]) => {
  const main = items.find((i) => i.primary) ?? items[0];
  return items.map((i) => ({ ...i, primary: i === main }));
};
export function ProductMedia({
  form,
}: {
  form: UseFormReturn<ProductTypeInput>;
}) {
  const watch = useWatch({ control: form.control, name: "gallery" });
  const variants = useWatch({ control: form.control, name: "variants" });
  const multiple = useWatch({ control: form.control, name: "hasVariants" });
  const [library, setLibrary] = useState<Library>();
  const [open, display] = useState(false);
  const [editing, edit] = useState<Item>();
  const [urls, setUrls] = useState<string>();
  const [scope, choose] = useState("p");
  const [picked, pick] = useState("");
  const [targets, assign] = useState<string[]>([]);
  const [notice, alertUser] = useState("");
  const [tasks, setTasks] = useState<Task[]>([]);
  const queue = useRef(Promise.resolve());
  const jobs = useRef(new Map<string, Task>());
  const drag = useRef("");
  const refresh = () => {
    api
      .get<Library>("/media/usage")
      .then((r) => setLibrary(r.data))
      .catch((e) => alertUser(getErrorMessage(e)));
  };
  useEffect(() => {
    refresh();
    const current = jobs.current;
    return () => {
      for (const t of current.values()) t.controller.abort();
    };
  }, []);
  const options = new Map<number, string>();
  const choices = multiple
    ? variants.flatMap((v) => {
        if (!v.options?.length) return [];
        for (const o of v.options)
          options.set(o.optionId, o.typeName + " · " + o.value);
        return [
          {
            key: v.id
              ? "v:" + v.id
              : "n:" +
                v.options
                  .map((o) => o.optionId)
                  .sort((a, b) => a - b)
                  .join(","),
            name: v.options.map((o) => o.value).join(" / "),
          },
        ];
      })
    : [];
  const groups = [
    { key: "p", name: "Product" },
    ...[...options].map(([id, name]) => ({
      key: "o:" + id,
      name: "All " + name,
    })),
    ...choices,
  ];
  const items = (watch?.items ?? []).filter((i) => i.scope === scope);
  const active =
    items.find((i) => i.id === picked) ??
    items.find((i) => i.primary) ??
    items[0];
  const max = (key: string) =>
    key === "p" ? library?.limits.product : library?.limits.variant;
  function change(target: string, fn: (items: Item[]) => Item[]) {
    const draft = form.getValues("gallery") ?? { revision: 0, items: [] };
    const old = draft.items.filter((i) => i.scope === target);
    const next = normalize(fn(old));
    if (next.length > Math.max(max(target) ?? 0, old.length)) {
      alertUser("Gallery full. Uploaded files are available in the library.");
      return;
    }
    form.setValue(
      "gallery",
      {
        revision: draft.revision,
        items: [...draft.items.filter((i) => i.scope !== target), ...next],
      },
      { shouldDirty: true },
    );
  }
  function add(ids: string[], target = scope, replace?: string) {
    change(target, (rows) => {
      const next = [...rows];
      for (const id of ids) {
        if (next.some((i) => i.id === id)) {
          alertUser("This image is already in the gallery.");
          continue;
        }
        const index = next.findIndex((i) => i.id === replace);
        const item = {
          alt: "",
          caption: "",
          primary: false,
          visible: true,
          ...next[index],
          scope: target,
          id,
          preview: filePath(id),
        };
        if (index >= 0) next[index] = item;
        else next.push(item);
      }
      return next;
    });
    pick(ids[0] ?? "");
  }
  function sync() {
    const list = [...jobs.current.values()];
    setTasks(list);
    form.setValue("mediaPending", list.length > 0, { shouldDirty: true });
  }
  function cancel(t: Task) {
    t.controller.abort();
    jobs.current.delete(t.key);
    sync();
  }
  function upload(
    sources: (string | File)[],
    replace?: string,
    target = scope,
    edited = false,
  ) {
    alertUser("");
    if (!library || sources.length > library.limits.batch) {
      alertUser(
        "Select up to " + (library?.limits.batch ?? 0) + " files at once.",
      );
      return;
    }
    for (const source of sources) {
      const controller = new AbortController();
      const t: Task = {
        key: crypto.randomUUID(),
        source,
        controller,
        target,
        replace,
        status: "Waiting",
        edited,
      };
      jobs.current.set(t.key, t);
      sync();
      queue.current = queue.current.then(async () => {
        const signal = controller.signal;
        if (signal.aborted) return;
        try {
          t.status = typeof source === "string" ? "Importing" : "Uploading";
          sync();
          if (
            typeof source !== "string" &&
            (!accept.split(",").includes(source.type) ||
              source.size > library.limits.file)
          )
            throw Error(
              "Use JPEG, PNG, WebP or AVIF up to " + mb(library.limits.file),
            );
          const result =
            typeof source === "string"
              ? await api.post("/media/import", { url: source }, { signal })
              : await api.post("/media/upload", source, {
                  params: {
                    name: source.name,
                    edited: edited ? "1" : undefined,
                  },
                  headers: { "Content-Type": source.type },
                  signal,
                  onUploadProgress: (e) => {
                    if (!signal.aborted && jobs.current.has(t.key)) {
                      t.status =
                        e.progress === 1
                          ? "Processing"
                          : Math.round((e.progress ?? 0) * 100) + "%";
                      sync();
                    }
                  },
                });
          if (signal.aborted) return;
          add([result.data.id], target, replace);
          jobs.current.delete(t.key);
          refresh();
        } catch (e) {
          if (signal.aborted) return;
          t.failed = true;
          t.status = getErrorMessage(e);
        }
        sync();
      });
    }
  }
  function patch(fields: Partial<Item>) {
    change(scope, (rows) =>
      rows.map((i) => (i.id === active?.id ? { ...i, ...fields } : i)),
    );
  }
  function move(id: string, to: number) {
    change(scope, (rows) => {
      const index = rows.findIndex((i) => i.id === id);
      if (index < 0 || to < 0 || to >= rows.length) return rows;
      const next = [...rows];
      next.splice(to, 0, ...next.splice(index, 1));
      return next;
    });
  }
  const index = items.findIndex((i) => i.id === active?.id);
  const over =
    library?.limits.quota && library.used >= library.limits.quota * 0.85;
  const stale = [
    ...new Set(
      watch?.items
        .map((i) => i.scope)
        .filter((k) => !groups.some((g) => g.key === k)),
    ),
  ];
  return (
    <fieldset
      className="mb-5 min-w-0 space-y-3 border-b pb-5 text-sm"
      disabled={form.formState.isSubmitting}
      onPaste={(e) => {
        if (e.clipboardData.files.length) {
          e.preventDefault();
          upload(Array.from(e.clipboardData.files));
        }
      }}
    >
      <legend className="mb-3 flex w-full justify-between font-semibold">
        Product media{" "}
        <span className="text-xs font-normal text-muted-foreground">
          {items.length} images ·{" "}
          {Math.max(0, (max(scope) ?? 0) - items.length)} left
        </span>
      </legend>
      {(groups.length > 1 || stale.length > 0) && (
        <select
          className={action + " w-full"}
          aria-label="Gallery"
          value={scope}
          onChange={(e) => {
            choose(e.target.value);
            pick("");
            assign([]);
          }}
        >
          {groups.map((g) => (
            <option value={g.key} key={g.key}>
              {g.name} (
              {watch?.items.filter((i) => i.scope === g.key).length ?? 0})
            </option>
          ))}
        </select>
      )}
      {stale.length > 0 && (
        <button
          type="button"
          className={action + " text-amber-700"}
          onClick={() => {
            for (const key of stale) change(key, () => []);
            choose("p");
          }}
        >
          Remove assignments to removed variants
        </button>
      )}
      {active && (
        <>
          <div className="relative rounded-xl bg-muted/60 p-2">
            <MediaImage
              className="h-40 w-full object-contain"
              src={active.preview}
              alt={active.alt || "Selected photo"}
            />
            <span className="absolute left-2 top-2 rounded-full bg-background px-2 py-1 text-xs shadow-sm">
              {active.primary ? "★ Primary" : index + 1} ·{" "}
              {active.visible ? "Storefront" : "POS only"}
            </span>
          </div>
          <div className="grid grid-cols-4 gap-2">
            {items.map((i, n) => (
              <button
                type="button"
                key={i.id}
                draggable
                aria-label={"Photo " + (n + 1)}
                aria-pressed={active.id === i.id}
                onDragStart={(e) => {
                  drag.current = i.id;
                  e.dataTransfer.setData("text/plain", i.id);
                }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  move(drag.current, n);
                }}
                onClick={() => pick(i.id)}
                className="relative cursor-grab rounded-lg border p-1 aria-pressed:ring-2 aria-pressed:ring-primary"
              >
                <MediaImage
                  src={i.preview?.replace(/\/medium$/, "/thumbnail")}
                  alt={i.alt}
                  className="aspect-square w-full object-contain"
                />
                {i.primary && (
                  <Star className="absolute top-0 left-0 size-4 fill-amber-400" />
                )}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            {active.id.startsWith("legacy") ? (
              "Legacy image"
            ) : (
              <span className="text-green-700">✓ Ready</span>
            )}{" "}
            · Drag photos or use arrows to reorder
          </p>
          <div className="flex flex-wrap gap-1">
            <button
              className={action}
              type="button"
              disabled={!index}
              aria-label="Move earlier"
              onClick={() => move(active.id, index - 1)}
            >
              ←
            </button>
            <button
              className={action}
              type="button"
              disabled={index === items.length - 1}
              aria-label="Move later"
              onClick={() => move(active.id, index + 1)}
            >
              →
            </button>
            <button
              className={action}
              type="button"
              disabled={active.primary}
              onClick={() =>
                change(scope, (rows) =>
                  rows.map((i) => ({ ...i, primary: i.id === active.id })),
                )
              }
            >
              Make primary
            </button>
            {library?.limits.editing && !active.id.startsWith("legacy") && (
              <button
                type="button"
                className={action}
                onClick={() => edit(active)}
              >
                Edit
              </button>
            )}
            <label className={action + " cursor-pointer focus-within:ring-2"}>
              Replace
              <input
                className="sr-only"
                type="file"
                accept={accept}
                onChange={(e) => {
                  upload(Array.from(e.target.files ?? []), active.id);
                  e.target.value = "";
                }}
              />
            </label>
            <button
              type="button"
              className={action + " text-red-600"}
              onClick={() =>
                change(scope, (rows) => rows.filter((i) => i.id !== active.id))
              }
            >
              Remove
            </button>
          </div>
          <details>
            <summary className="cursor-pointer">
              Description & visibility
            </summary>
            <input
              className={action + " my-2 w-full"}
              maxLength={250}
              aria-label="Alt text"
              placeholder="Describe this image for screen readers"
              value={active.alt}
              onChange={(e) => patch({ alt: e.target.value })}
            />
            <input
              className={action + " mb-2 w-full"}
              maxLength={500}
              aria-label="Caption"
              placeholder="Caption"
              value={active.caption}
              onChange={(e) => patch({ caption: e.target.value })}
            />
            <label>
              <input
                type="checkbox"
                checked={active.visible}
                onChange={(e) => patch({ visible: e.target.checked })}
              />{" "}
              Show on storefront when published
            </label>
          </details>
          {choices.length > 0 && (
            <details>
              <summary className="cursor-pointer">
                Share gallery with variants
              </summary>
              <div className="max-h-44 overflow-auto">
                {groups
                  .filter((g) => g.key !== scope)
                  .map((g) => (
                    <label key={g.key} className="block py-1">
                      <input
                        type="checkbox"
                        checked={targets.includes(g.key)}
                        onChange={(e) =>
                          assign(
                            e.target.checked
                              ? [...targets, g.key]
                              : targets.filter((k) => k !== g.key),
                          )
                        }
                      />{" "}
                      {g.name}
                    </label>
                  ))}
              </div>
              <button
                className={action}
                type="button"
                onClick={() =>
                  assign(choices.map((c) => c.key).filter((k) => k !== scope))
                }
              >
                Select all variants
              </button>
              <button
                type="button"
                className={action}
                onClick={() => {
                  for (const key of targets)
                    change(key, (rows) => [
                      ...rows,
                      ...items
                        .filter(
                          (i) =>
                            !i.id.startsWith("legacy") &&
                            !rows.some((r) => r.id === i.id),
                        )
                        .map((i) => ({ ...i, scope: key })),
                    ]);
                  assign([]);
                }}
              >
                Assign managed photos
              </button>
              <button
                type="button"
                className={action}
                onClick={() => {
                  for (const key of targets)
                    change(key, (rows) =>
                      rows.filter((r) => !items.some((i) => i.id === r.id)),
                    );
                  assign([]);
                }}
              >
                Unassign matching
              </button>
            </details>
          )}
        </>
      )}
      {!active && scope !== "p" && (
        <p>Uses the matching option or product gallery.</p>
      )}
      <label
        className="flex cursor-pointer flex-col items-center gap-1 rounded-xl border border-dashed border-primary/40 bg-primary/5 p-4 text-center hover:bg-primary/10 focus-within:ring-2"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          upload(Array.from(e.dataTransfer.files));
        }}
      >
        <CloudUpload className="size-6 text-primary" />
        <b>Choose photos</b>
        <span className="text-xs text-muted-foreground">
          Drop or paste here ·{" "}
          {library ? mb(library.limits.file) + " each" : "Loading limits…"}
        </span>
        <input
          aria-label="Choose photos"
          className="sr-only"
          type="file"
          multiple
          disabled={!library}
          accept={accept}
          onChange={(e) => {
            upload(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
      </label>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={!library?.limits.library}
          className={action}
          onClick={() => display(true)}
        >
          <Images className="mr-1 inline size-4" />
          Media library
        </button>
        <button
          type="button"
          className={action}
          onClick={() => setUrls(urls === undefined ? "" : undefined)}
        >
          <Link2 className="mr-1 inline size-4" />
          Add URL
        </button>
      </div>
      {urls !== undefined && (
        <>
          <textarea
            className={action + " w-full"}
            placeholder="One direct HTTPS image per line"
            value={urls}
            onChange={(e) => setUrls(e.target.value)}
          />
          <button
            type="button"
            className={action}
            onClick={() => {
              upload(urls.trim().split(/\s+/));
              setUrls(undefined);
            }}
            disabled={!urls.trim()}
          >
            Import images
          </button>
        </>
      )}
      <div aria-live="polite">
        {tasks.length > 0 && (
          <p>Finish, retry or cancel uploads before saving.</p>
        )}
        {tasks.map((t) => (
          <div className="break-all py-1" key={t.key}>
            <span className={t.failed ? "text-red-600" : "text-blue-600"}>
              {typeof t.source === "string" ? "URL" : t.source.name} ·{" "}
              {t.status}
            </span>
            {t.failed && (
              <button
                type="button"
                className={action}
                onClick={() => {
                  cancel(t);
                  upload([t.source], t.replace, t.target, t.edited);
                }}
              >
                Retry
              </button>
            )}
            <button type="button" className={action} onClick={() => cancel(t)}>
              Cancel
            </button>
          </div>
        ))}
        {notice && (
          <p role="alert" className="text-amber-700">
            {notice}
          </p>
        )}
      </div>
      {library && (
        <p
          className={
            "text-xs " + (over ? "text-amber-700" : "text-muted-foreground")
          }
        >
          {mb(library.used)} used{" "}
          {library.limits.quota ? "of " + mb(library.limits.quota) : ""}{" "}
          {over ? "· Remove unused files or upgrade your plan." : ""}
        </p>
      )}
      {open && (
        <MediaLibrary
          close={() => display(false)}
          refresh={refresh}
          choose={(ids) => {
            add(ids);
            display(false);
          }}
        />
      )}
      {editing && (
        <MediaEditor
          src={editing.preview!}
          done={(file) => {
            upload([file], editing.id, scope, true);
            edit(undefined);
          }}
          close={() => edit(undefined)}
        />
      )}
    </fieldset>
  );
}
