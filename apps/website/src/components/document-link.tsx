"use client";

import edition from "../../public/documentation/manifest.json";
import { Download, Link2 } from "lucide-react";
import { useState } from "react";

export function PdfLink({
  slug,
  label,
  className,
}: {
  slug: string;
  label: string;
  className: string;
}) {
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const guide = edition.guides.find((g) => g.slug === slug);
  if (!guide)
    return (
      <a href="/developers#library" className={className}>
        Find a guide
      </a>
    );
  const file = guide.file;
  return (
    <>
      <a
        className={className}
        href={"/documentation/latest/" + file}
        download={file}
        aria-label={label === "Download" ? "Download " + guide.title + " PDF" : undefined}
        aria-busy={busy}
        onClick={async (e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          if (busy) return;
          const href = e.currentTarget.href;
          setFailed(false);
          setBusy(true);
          try {
            const response = await fetch(href, { signal: AbortSignal.timeout(30000) });
            if (!response.ok || !response.headers.get("content-type")?.includes("application/pdf"))
              throw Error();
            const blob = await response.blob();
            if (blob.size !== guide.bytes || (await blob.slice(0, 5).text()) !== "%PDF-")
              throw Error();
            if (window.crypto?.subtle) {
              const bytes = await window.crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
              const hash = Array.from(new Uint8Array(bytes), (n) =>
                n.toString(16).padStart(2, "0"),
              ).join("");
              if (hash !== guide.sha256) throw Error();
            }
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = file;
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            setTimeout(() => URL.revokeObjectURL(url), 60000);
          } catch {
            setFailed(true);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Download size={16} aria-hidden="true" /> {busy ? "Preparing PDF…" : label}
      </a>
      {failed && (
        <span role="alert" className="basis-full rounded-lg bg-white p-2 text-sm text-red-800">
          Download unavailable. Refresh this page or{" "}
          <a
            className="underline"
            href={slug === "webhooks" ? "/developers/webhooks" : "/developers#online-guide"}
          >
            read online
          </a>
          .
        </span>
      )}
    </>
  );
}

export function CopyGuide({ className }: { className: string }) {
  const [message, setMessage] = useState("");
  return (
    <>
      <button
        type="button"
        className={className}
        onClick={async () => {
          const url = new URL("/documentation/latest/ezpos-complete-guide.pdf", location.origin)
            .href;
          try {
            await navigator.clipboard.writeText(url);
            setMessage("PDF link copied");
          } catch {
            setMessage(url);
          }
        }}
      >
        <Link2 size={16} aria-hidden="true" />
        Copy PDF link
      </button>
      <span role="status" className="text-xs break-all select-all">
        {message}
      </span>
    </>
  );
}
