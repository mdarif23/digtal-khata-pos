import { useState } from "react";
import { Button } from "@/components/ui/button";
import { getErrorMessage } from "@/utils/getErrorMessage";
import type { TransferDetail } from "./stockTransfers.api";
import { getTransferDocuments, makeTransferPdf, printTransferDocument, transferPdfFilename } from "./transferPdf";

export function TransferDocumentsPanel({ transfer, canShare }: { transfer: TransferDetail; canShare: boolean }) {
  const [selected, setSelected] = useState("order");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const documents = getTransferDocuments(transfer);
  const chosen = documents.find((document) => document.id === selected) ?? documents[0]!;
  const subject = `${chosen.title} · ${transfer.transferNumber}`;
  const message = `${subject}\n${transfer.businessName}\n${transfer.fromLocationName} → ${transfer.toLocationName}`;

  async function download() {
    setBusy(true);
    setError("");
    try {
      const pdf = await makeTransferPdf(transfer, chosen);
      const url = URL.createObjectURL(pdf);
      const link = window.document.createElement("a");
      link.download = transferPdfFilename(transfer, chosen);
      link.href = url;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  function print() {
    setError("");
    try {
      printTransferDocument(transfer, chosen);
    } catch (cause) {
      setError(getErrorMessage(cause));
    }
  }

  return <details className="rounded-md border p-3 text-sm">
    <summary className="cursor-pointer font-medium">Transfer documents</summary>
    <div className="mt-3 grid gap-2">
      <label className="grid gap-1">Document
        <select value={chosen.id} onChange={(event) => setSelected(event.target.value)} className="rounded-md border bg-background p-2">
          {documents.map((document) => <option key={document.id} value={document.id}>{document.title}</option>)}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void download()}>
          {busy ? "Preparing PDF…" : "Download PDF"}
        </Button>
        <Button variant="ghost" size="sm" onClick={print}>Print</Button>
      </div>
      {canShare && <details>
        <summary className="cursor-pointer">Share document</summary>
        <p className="my-1 text-muted-foreground">Download the PDF and attach it in your messaging app.</p>
        <div className="flex flex-wrap gap-3">
          <a className="underline" href={`mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}`}>Open email draft</a>
          <a className="underline" href={`https://wa.me/?text=${encodeURIComponent(message)}`} target="_blank" rel="noreferrer">Open WhatsApp</a>
        </div>
      </details>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  </details>;
}
