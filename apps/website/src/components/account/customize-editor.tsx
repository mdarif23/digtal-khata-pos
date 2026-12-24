"use client";
import { ReadinessPanel } from "./store-readiness";
import { managementText as mt } from "@/lib/management-text";
import { useBn } from "../locale";
import { scheduleLoad } from "@/lib/schedule-load";

import { useStoreWorkspace } from "./store-shell";
import { createStorePreview, STOREFRONT_BASE_DOMAIN } from "@/lib/api/online-store";
import { useRef, type SetStateAction, useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import {
  fetchStorefront,
  publishStorefront,
  updateDraftConfig,
  type StorefrontDetail,
} from "@/lib/api/online-store";
import {
  ADDABLE_SECTION_TYPES,
  createSection,
  moveSection,
  removeSection,
  SECTION_TYPE_LABELS,
  TOKEN_FIELDS,
  toggleSection,
  updateSectionProps,
  type StorefrontConfig,
} from "@/lib/online-store-helpers";
import { MediaPicker } from "./media-picker";

/** Which props each section type exposes in the editor. */
const PROP_FIELDS: Record<
  string,
  Array<{
    key: string;
    label: string;
    kind: "text" | "textarea" | "url" | "image" | "select" | "number";
    options?: Array<{ value: string; label: string }>;
  }>
> = {
  announcement: [
    { key: "text", label: "Text", kind: "text" },
    { key: "linkUrl", label: "Link (optional)", kind: "url" },
  ],
  hero: [
    { key: "heading", label: "Heading", kind: "text" },
    { key: "subheading", label: "Subheading", kind: "textarea" },
    { key: "imageUrl", label: "Background image", kind: "image" },
    { key: "imageAlt", label: "Image description", kind: "text" },
    { key: "cropX", label: "Horizontal focal point (0–100)", kind: "number" },
    { key: "cropY", label: "Vertical focal point (0–100)", kind: "number" },
    { key: "ctaLabel", label: "Button label", kind: "text" },
    { key: "ctaHref", label: "Button link", kind: "url" },
    {
      key: "align",
      label: "Alignment",
      kind: "select",
      options: [
        { value: "left", label: "Left" },
        { value: "center", label: "Center" },
        { value: "right", label: "Right" },
      ],
    },
    { key: "overlayOpacity", label: "Image overlay (0-100)", kind: "number" },
  ],
  "featured-categories": [{ key: "heading", label: "Heading", kind: "text" }],
  "featured-products": [{ key: "heading", label: "Heading", kind: "text" }],
  "best-sellers": [
    { key: "heading", label: "Heading", kind: "text" },
    { key: "limit", label: "Products to show (1-12)", kind: "number" },
  ],
  "new-arrivals": [
    { key: "heading", label: "Heading", kind: "text" },
    { key: "limit", label: "Products to show (1-12)", kind: "number" },
  ],
  "promo-banners": [{ key: "heading", label: "Heading", kind: "text" }],
  brands: [{ key: "heading", label: "Heading", kind: "text" }],
  testimonials: [{ key: "heading", label: "Heading", kind: "text" }],
  newsletter: [
    { key: "heading", label: "Heading", kind: "text" },
    { key: "subheading", label: "Subheading", kind: "textarea" },
    { key: "buttonLabel", label: "Button label", kind: "text" },
  ],
};

export function CustomizeEditor() {
  const bn = useBn();
  const params = useParams<{ id: string }>();
  const storeId = Number(params?.id);
  const { businessId } = useActiveBusiness();
  const [store, setStore] = useState<StorefrontDetail | null>(null);
  const [history, record] = useState<{
    past: StorefrontConfig[];
    next: StorefrontConfig[];
    value: StorefrontConfig | null;
  }>({ past: [], next: [], value: null });
  const config = history.value;
  const [saved, setSaved] = useState("");
  const [conflict, setConflict] = useState(false);
  const [preview, showPreview] = useState("");
  const [width, resize] = useState(390);
  const inFlight = useRef(false);
  const revision = useRef(0);
  const { refresh } = useStoreWorkspace();
  const dirty = !!config && JSON.stringify(config) !== saved;
  function setConfig(change: SetStateAction<StorefrontConfig | null>) {
    record((h) => {
      const value = typeof change === "function" ? change(h.value) : change;
      return value === h.value
        ? h
        : { value, past: h.value ? [...h.past.slice(-39), h.value] : [], next: [] };
    });
  }
  function travel(forward: boolean) {
    record((h) => {
      const from = forward ? h.next : h.past;
      if (!h.value || !from.length) return h;
      const value = from[from.length - 1]!;
      return forward
        ? { value, past: [...h.past, h.value], next: from.slice(0, -1) }
        : { value, past: from.slice(0, -1), next: [...h.next, h.value] };
    });
  }

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [message, setMessage] = useState<{
    tone: "info" | "warning";
    text: string;
    role?: "alert";
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [pickerFor, setPickerFor] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!businessId || !Number.isInteger(storeId) || storeId <= 0) return;
    const result = await fetchStorefront(businessId, storeId);
    if (result.ok && result.data) {
      setStore(result.data);
      revision.current = result.data.designRevision ?? 0;
      setConflict(false);
      record({ value: result.data.draftConfig as unknown as StorefrontConfig, past: [], next: [] });
      setSaved(JSON.stringify(result.data.draftConfig));
    } else {
      setMessage({ tone: "warning", text: result.message, role: "alert" });
    }
  }, [businessId, storeId]);

  useEffect(() => {
    return scheduleLoad(() => load());
  }, [load]);

  const save = useCallback(async (): Promise<boolean> => {
    if (!businessId || !config || conflict || inFlight.current) return false;
    if (!dirty) return true;
    inFlight.current = true;
    setBusy(true);
    try {
      const r = await updateDraftConfig(businessId, storeId, config, revision.current);
      if (!r.ok || r.data?.designRevision === undefined) {
        if (r.status === 409) setConflict(true);
        setMessage({ tone: "warning", text: r.message, role: "alert" });
        return false;
      }
      revision.current = r.data.designRevision;
      setSaved(JSON.stringify(config));
      setMessage({ tone: "info", text: bn ? "খসড়া সংরক্ষিত" : "Draft saved" });
      return true;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [businessId, storeId, config, conflict, dirty, bn]);
  useEffect(() => {
    if (!dirty) return;
    const guard = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    const leave = (e: MouseEvent) => {
      if (
        e.target instanceof Element &&
        e.target.closest("a[href]") &&
        !window.confirm("Leave with unsaved changes?")
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", guard);
    document.addEventListener("click", leave, true);
    const timer = setTimeout(() => void save(), 1400);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("beforeunload", guard);
      document.removeEventListener("click", leave, true);
    };
  }, [save, dirty, saved]);
  async function openPreview() {
    if (!businessId || !store || !(await save())) return;
    const r = await createStorePreview(businessId, storeId);
    if (r.data?.token)
      showPreview(
        "https://" +
          store.subdomain +
          "." +
          STOREFRONT_BASE_DOMAIN +
          "/?preview=" +
          encodeURIComponent(r.data.token),
      );
    else setMessage({ tone: "warning", text: r.message });
  }
  async function saveAndPublish() {
    if (!(await save())) return;
    if (!businessId) return;
    setBusy(true);
    const result = await publishStorefront(businessId, storeId, revision.current);
    setBusy(false);
    setMessage({
      tone: result.ok ? "info" : "warning",
      text: result.message,
      role: result.ok ? undefined : "alert",
    });
    if (result.ok) {
      await refresh();
    }
  }

  function patch(sectionId: string, key: string, value: unknown) {
    setConfig((current) =>
      current ? updateSectionProps(current, sectionId, { [key]: value }) : current,
    );
  }

  if (!store || !config) {
    return message ? (
      <Alert tone={message.tone} title={message.text} role={message.role ?? "status"} />
    ) : (
      <p className="text-sm text-slate-500" role="status">
        {bn ? "এডিটর লোড হচ্ছে…" : "Loading editor…"}
      </p>
    );
  }

  return (
    <div className="space-y-8">
      <section className="space-y-3 rounded-xl border bg-white p-4">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <button
            disabled={!history.past.length}
            onClick={() => travel(false)}
            className="disabled:opacity-40"
          >
            ↶ Undo
          </button>
          <button
            disabled={!history.next.length}
            onClick={() => travel(true)}
            className="disabled:opacity-40"
          >
            ↷ Redo
          </button>
          <span role="status">
            {conflict
              ? "Another editor saved this design"
              : busy
                ? "Saving…"
                : dirty
                  ? "Unsaved changes"
                  : "Saved draft"}
          </span>
          <button
            disabled={busy || conflict}
            className="rounded-lg bg-indigo-700 px-3 py-2 text-white"
            onClick={openPreview}
          >
            {preview ? "Refresh preview" : "Preview draft"}
          </button>
        </div>
        {conflict && (
          <div role="alert" className="space-y-2 text-amber-900">
            <p>Save a copy of your edits before reloading. Automatic saving has stopped.</p>
            <a
              className="underline"
              download="my-draft.json"
              href={"data:application/json;charset=utf-8," + encodeURIComponent(JSON.stringify(config))}
            >
              Download my edits
            </a>
            <button
              className="ml-4 underline"
              onClick={() => {
                if (confirm("Discard your edits and load the latest draft?")) void load();
              }}
            >
              Reload latest
            </button>
          </div>
        )}
        {preview && (
          <>
            <div className="flex flex-wrap gap-3">
              {[390, 768, 1280].map((n, i) => (
                <button
                  key={n}
                  aria-pressed={width === n}
                  className={width === n ? "font-semibold text-indigo-700" : ""}
                  onClick={() => resize(n)}
                >
                  {["Mobile", "Tablet", "Desktop"][i]}
                </button>
              ))}
              <a href={preview} target="_blank" rel="noreferrer">
                Open ↗
              </a>
              <button onClick={() => showPreview("")}>Close</button>
            </div>
            <div className="overflow-auto bg-slate-100 p-2">
              <iframe
                title="Storefront draft preview"
                referrerPolicy="no-referrer"
                className="mx-auto h-[580px] border bg-white"
                style={{ width, minWidth: width }}
                src={preview}
                sandbox="allow-scripts allow-same-origin"
              />
            </div>
          </>
        )}
        <div className="grid gap-3 sm:grid-cols-3">
          {["logoUrl", "faviconUrl", "socialImage"].map((field, i) => (
            <label className="min-w-0 text-sm" key={field}>
              {["Logo", "Favicon", "Social image"][i]}
              <input
                className="mt-1 w-full rounded border p-2"
                placeholder="https://…"
                value={config.tokens[field] ?? ""}
                onChange={(e) => {
                  const tokens = { ...config.tokens };
                  if (e.target.value) tokens[field] = e.target.value;
                  else delete tokens[field];
                  setConfig({ ...config, tokens });
                }}
              />
              <button className="underline" onClick={() => setPickerFor("token:" + field)}>
                Choose image
              </button>
            </label>
          ))}
        </div>
        <p className="text-xs text-slate-500">
          Design, menus and pages go live on publication. Product visibility, inventory and prices update
          immediately.
        </p>
      </section>
      <ReadinessPanel store={store} compact />
      {message ? (
        <Alert tone={message.tone} title={message.text} role={message.role ?? "status"} />
      ) : null}

      <section className="rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="font-semibold text-slate-900">{bn ? "ডিজাইন" : "Design"}</h2>
        <p className="mt-1 text-sm text-slate-600">
          {bn ? "পুরো স্টোরের রং, ফন্ট ও বিন্যাস।" : "Colors, typography and layout for your whole store."}
        </p>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {TOKEN_FIELDS.map((field) => {
            const value = config.tokens[field.key] ?? "";
            return (
              <div key={field.key}>
                <label
                  htmlFor={`token-${field.key}`}
                  className="block text-sm font-medium text-slate-700"
                >
                  {mt(bn, field.label)}
                </label>
                {field.kind === "color" ? (
                  <span className="mt-1 flex items-center gap-2">
                    <input
                      id={`token-${field.key}`}
                      type="color"
                      value={/^#[0-9a-fA-F]{6}$/.test(value) ? value : "#000000"}
                      onChange={(event) =>
                        setConfig((current) =>
                          current
                            ? {
                                ...current,
                                tokens: {
                                  ...current.tokens,
                                  [field.key]: event.target.value,
                                },
                              }
                            : current,
                        )
                      }
                      className="h-9 w-14 cursor-pointer rounded border border-slate-300"
                    />
                    <input
                      value={value}
                      onChange={(event) =>
                        setConfig((current) =>
                          current
                            ? {
                                ...current,
                                tokens: {
                                  ...current.tokens,
                                  [field.key]: event.target.value,
                                },
                              }
                            : current,
                        )
                      }
                      className="w-28 rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
                      aria-label={`${mt(bn, field.label)} hex value`}
                    />
                  </span>
                ) : (
                  <select
                    id={`token-${field.key}`}
                    value={value}
                    onChange={(event) =>
                      setConfig((current) =>
                        current
                          ? {
                              ...current,
                              tokens: {
                                ...current.tokens,
                                [field.key]: event.target.value,
                              },
                            }
                          : current,
                      )
                    }
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  >
                    <option value="">{bn ? "ডিফল্ট" : "Default"}</option>
                    {field.options?.map((option) => (
                      <option key={option.value} value={option.value}>
                        {mt(bn, option.label)}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold text-slate-900">
            {bn ? "হোমপেজের অংশগুলো" : "Homepage sections"}
          </h2>
          <span className="text-xs text-slate-500">
            {bn ? "উপর থেকে নিচের ক্রমে দেখা যাবে" : "Top to bottom = live order"}
          </span>
        </div>

        <ul className="mt-4 space-y-2">
          {config.sections.map((section, index) => (
            <li key={section.id} className="rounded-lg border border-slate-200 bg-slate-50/60">
              <div className="flex flex-wrap items-center gap-2 p-3">
                <span className="flex-1 text-sm font-medium text-slate-900">
                  {SECTION_TYPE_LABELS[section.type] ?? section.type}
                  {section.enabled ? null : (
                    <span className="ml-2 rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-slate-500">
                      {bn ? "লুকানো" : "hidden"}
                    </span>
                  )}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setExpandedId(expandedId === section.id ? null : section.id)}
                >
                  {expandedId === section.id ? mt(bn, "Close") : mt(bn, "Edit")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setConfig((c) => (c ? moveSection(c, section.id, -1) : c))}
                  aria-label={"Move " + section.type + " up"}
                  disabled={index === 0}
                >
                  ↑
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setConfig((c) => (c ? moveSection(c, section.id, 1) : c))}
                  aria-label={"Move " + section.type + " down"}
                  disabled={index === config.sections.length - 1}
                >
                  ↓
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setConfig((c) => (c ? toggleSection(c, section.id) : c))}
                >
                  {section.enabled ? mt(bn, "Hide") : mt(bn, "Show")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setConfig((c) => (c ? removeSection(c, section.id) : c))}
                >
                  {bn ? "সরান" : "Remove"}
                </Button>
              </div>

              {expandedId === section.id ? (
                <div className="space-y-3 border-t border-slate-200 bg-white p-4">
                  {["featured-products", "featured-categories"].includes(section.type) && (
                    <label>
                      Featured IDs, comma separated
                      <input
                        className="block w-full rounded border p-2"
                        defaultValue={String(
                          section.props[
                            section.type === "featured-products" ? "productIds" : "categoryIds"
                          ] ?? "",
                        )}
                        onBlur={(e) =>
                          patch(
                            section.id,
                            section.type === "featured-products" ? "productIds" : "categoryIds",
                            e.target.value.split(",").filter(Boolean).map(Number),
                          )
                        }
                      />
                    </label>
                  )}
                  {section.type === "testimonials" && (
                    <label>
                      One review per line · Author | Quote
                      <textarea
                        className="block w-full rounded border p-2"
                        defaultValue={(section.props.items as { quote: string; authorName: string }[])
                          .map((t) => t.authorName + " | " + t.quote)
                          .join("\n")}
                        onBlur={(e) =>
                          patch(
                            section.id,
                            "items",
                            e.target.value
                              .split("\n")
                              .filter(Boolean)
                              .map((row) => {
                                const [authorName, ...quote] = row.split("|");
                                return { authorName, quote: quote.join("|") };
                              }),
                          )
                        }
                      />
                    </label>
                  )}
                  {(PROP_FIELDS[section.type] ?? []).map((field) => {
                    const value = section.props[field.key];
                    const fieldId = `${section.id}-${field.key}`;
                    if (field.kind === "select") {
                      return (
                        <div key={field.key}>
                          <label htmlFor={fieldId} className="block text-sm font-medium text-slate-700">
                            {mt(bn, field.label)}
                          </label>
                          <select
                            id={fieldId}
                            value={String(value ?? "")}
                            onChange={(event) => patch(section.id, field.key, event.target.value)}
                            className="mt-1 w-full max-w-sm rounded-lg border border-slate-300 px-3 py-2 text-sm"
                          >
                            <option value="">{bn ? "ডিফল্ট" : "Default"}</option>
                            {field.options?.map((option) => (
                              <option key={option.value} value={option.value}>
                                {mt(bn, option.label)}
                              </option>
                            ))}
                          </select>
                        </div>
                      );
                    }
                    if (field.kind === "textarea") {
                      return (
                        <div key={field.key}>
                          <label htmlFor={fieldId} className="block text-sm font-medium text-slate-700">
                            {mt(bn, field.label)}
                          </label>
                          <textarea
                            id={fieldId}
                            value={String(value ?? "")}
                            onChange={(event) => patch(section.id, field.key, event.target.value)}
                            maxLength={240}
                            rows={2}
                            className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                          />
                        </div>
                      );
                    }
                    if (field.kind === "image") {
                      return (
                        <div key={field.key}>
                          <label htmlFor={fieldId} className="block text-sm font-medium text-slate-700">
                            {mt(bn, field.label)}
                          </label>
                          <div className="mt-1 flex items-center gap-2">
                            <input
                              id={fieldId}
                              value={String(value ?? "")}
                              onChange={(event) => patch(section.id, field.key, event.target.value)}
                              placeholder={
                                bn ? "ছবি আপলোড করুন বা ছবির লিংক দিন" : "Upload or paste an image URL"
                              }
                              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                            />
                            <Button size="sm" variant="outline" onClick={() => setPickerFor(section.id)}>
                              {bn ? "বেছে নিন" : "Browse"}
                            </Button>
                          </div>
                        </div>
                      );
                    }
                    return (
                      <div key={field.key}>
                        <label htmlFor={fieldId} className="block text-sm font-medium text-slate-700">
                          {mt(bn, field.label)}
                        </label>
                        <input
                          id={fieldId}
                          type={field.kind === "number" ? "number" : "text"}
                          value={String(value ?? "")}
                          onChange={(event) =>
                            patch(
                              section.id,
                              field.key,
                              field.kind === "number" ? Number(event.target.value) : event.target.value,
                            )
                          }
                          className="mt-1 w-full max-w-sm rounded-lg border border-slate-300 px-3 py-2 text-sm"
                        />
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </li>
          ))}
        </ul>

        <div className="mt-4">
          <p className="text-sm font-medium text-slate-700">{bn ? "অংশ যোগ করুন" : "Add a section"}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {ADDABLE_SECTION_TYPES.map((type) => (
              <Button
                key={type}
                size="sm"
                variant="outline"
                onClick={() => {
                  const section = createSection(type);
                  setExpandedId(section.id);
                  setConfig((current) =>
                    current ? { ...current, sections: [...current.sections, section] } : current,
                  );
                }}
              >
                + {SECTION_TYPE_LABELS[type]}
              </Button>
            ))}
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="font-semibold text-slate-900">{bn ? "নেভিগেশন মেনু" : "Navigation menu"}</h2>
        <p className="mt-1 text-sm text-slate-600">
          {bn
            ? "স্টোরের উপরে ও নিচে যে লিংকগুলো দেখা যাবে। যেমন"
            : "Links shown in your store header and footer. Use paths like"}{" "}
          <code className="rounded bg-slate-100 px-1">/products</code>{" "}
          {bn ? "বা পৃষ্ঠার পূর্ণ পথ যেমন" : "or full page links like"}{" "}
          <code className="rounded bg-slate-100 px-1">/pages/about-us</code>.
        </p>
        <NavLinksEditor
          title={bn ? "হেডারের লিংক" : "Header links"}
          links={config.navigation?.header ?? []}
          max={8}
          onChange={(links) =>
            setConfig((current) =>
              current
                ? {
                    ...current,
                    navigation: {
                      header: links,
                      footer: current.navigation?.footer ?? [],
                    },
                  }
                : current,
            )
          }
        />
        <NavLinksEditor
          title={bn ? "ফুটারের লিংক" : "Footer links"}
          links={config.navigation?.footer ?? []}
          max={12}
          onChange={(links) =>
            setConfig((current) =>
              current
                ? {
                    ...current,
                    navigation: {
                      header: current.navigation?.header ?? [],
                      footer: links,
                    },
                  }
                : current,
            )
          }
        />
      </section>

      <div className="sticky bottom-4 flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white/95 p-3 shadow-sm backdrop-blur">
        <Button onClick={() => void save()} disabled={busy}>
          {busy ? mt(bn, "Saving…") : mt(bn, "Save draft")}
        </Button>
        {store.access?.manage && store.status !== "suspended" && (
          <Button variant="outline" onClick={() => void saveAndPublish()} disabled={busy}>
            {bn ? "সংরক্ষণ ও প্রকাশ করুন" : "Save & publish"}
          </Button>
        )}
        <span className="text-xs text-slate-500">
          {bn
            ? "প্রকাশ করার আগে খসড়ার পরিবর্তন ক্রেতারা দেখবেন না।"
            : "Drafts never affect your live store until you publish."}
        </span>
      </div>

      <MediaPicker
        open={pickerFor !== null}
        onPick={(url) => {
          if (pickerFor?.startsWith("token:"))
            setConfig({ ...config, tokens: { ...config.tokens, [pickerFor.slice(6)]: url } });
          else if (pickerFor) patch(pickerFor, "imageUrl", url);
        }}
        onClose={() => setPickerFor(null)}
      />
    </div>
  );
}

function NavLinksEditor({
  title,
  links,
  max,
  onChange,
}: {
  title: string;
  links: Array<{ label: string; href: string }>;
  max: number;
  onChange: (links: Array<{ label: string; href: string }>) => void;
}) {
  const bn = useBn();
  return (
    <div className="mt-4">
      <p className="text-sm font-medium text-slate-700">{title}</p>
      <ul className="mt-2 space-y-2">
        {links.map((link, index) => (
          <li key={index} className="flex items-center gap-2">
            <input
              value={link.label}
              aria-label={`${title} link ${index + 1} label`}
              onChange={(event) => {
                const next = [...links];
                next[index] = { ...link, label: event.target.value };
                onChange(next);
              }}
              className="w-40 rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
              placeholder={bn ? "লেবেল" : "Label"}
            />
            <input
              value={link.href}
              aria-label={`${title} link ${index + 1} URL`}
              onChange={(event) => {
                const next = [...links];
                next[index] = { ...link, href: event.target.value };
                onChange(next);
              }}
              className="flex-1 rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
              placeholder="/products"
            />
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onChange(links.filter((_, i) => i !== index))}
            >
              {bn ? "সরান" : "Remove"}
            </Button>
          </li>
        ))}
      </ul>
      {links.length < max ? (
        <Button
          size="sm"
          variant="outline"
          className="mt-2"
          onClick={() => onChange([...links, { label: "", href: "" }])}
        >
          {bn ? "+ লিংক যোগ করুন" : "+ Add link"}
        </Button>
      ) : null}
    </div>
  );
}
