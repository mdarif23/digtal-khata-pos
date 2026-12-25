import { WindowsStockPicker } from "./WindowsStockPicker";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogClose,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import axios from "../../../../api/axios.js";

export function SerialPickerDialog(props:Parameters<typeof WebSerialPickerDialog>[0]){
  if (!props.serialDialogOpen) return null;
  if(!window.ezposDesktop) return <WebSerialPickerDialog key={props.variantId} {...props}/>;
  return props.serialDialogOpen ? <WindowsStockPicker key={props.variantId}
    kind="serial" variantId={props.variantId} selected={props.selected}
    apply={props.onConfirm} close={()=>props.setSerialDialogOpen(false)}/> : null;
}

function WebSerialPickerDialog({
  variantId,
  selected,
  onConfirm,
  serialDialogOpen,
  setSerialDialogOpen,
}: {
  variantId: number | undefined;
  selected: string[];
  onConfirm: (serials: string[]) => boolean | void;
  serialDialogOpen:boolean,
  setSerialDialogOpen: (open: boolean) => void
}) {
  const [available, setAvailable] = useState<string[]>([]);
  const [picked, setPicked] = useState<string[]>(selected);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState<"loading" | "error" | "ready">("loading");
  const [attempt, setAttempt] = useState(0);

  // A receipt or a sale can change this list while the product grid is open.
  // Each open/refresh must read the current branch and ignore late replies.
  useEffect(() => {
    const controller = new AbortController();
    setStatus("loading");
    setAvailable([]);
    setError("");
    if (!variantId || !navigator.onLine) {
      setStatus("error");
      setError(!variantId ? "Select a product option first." : "Reconnect to select serial numbers.");
      return;
    }
    void axios.get<string[]>(`variants/${variantId}/serials`, {
      signal: controller.signal, timeout: 8000, params: { check: Date.now() },
    }).then(({ data }) => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(data) || data.some(value => typeof value !== "string"))
        throw Error("Invalid serial number list");
      setAvailable(data);
      setStatus("ready");
    }).catch(() => {
      if (controller.signal.aborted) return;
      setStatus("error");
      setError("Could not load serial numbers. Check your connection and refresh.");
    });
    return () => controller.abort();
  }, [variantId, attempt]);

  const toggle = (serial: string) =>
    setPicked((prev) =>
      prev.includes(serial)
        ? prev.filter((s) => s !== serial)
        : [...prev, serial],
    );

  const handleScan = (code: string) => {
    const value = code.trim();
    if (!value) return;
    if (!available.includes(value)) {
      setError(`"${value}" is not in stock for this product`);
    } else if (picked.includes(value)) {
      setError(`"${value}" is already selected`);
    } else {
      setPicked((prev) => [...prev, value]);
      setError("");
    }
    setSearch("");
  };

  const visible = available.filter((s) =>
    s.toLowerCase().includes(search.toLowerCase()),
  );
  const unavailable = status === "ready" ? picked.filter(serial => !available.includes(serial)) : [];
  return (
    <Dialog open={serialDialogOpen} onOpenChange={setSerialDialogOpen}>
      <DialogContent className="sm:max-w-md z-100">
        <DialogHeader>
          <DialogTitle>Select serial numbers</DialogTitle>
          <DialogDescription>
            Selected: {picked.length}{status === "ready" && ` · In stock: ${available.length}`}
          </DialogDescription>
        </DialogHeader>

        <Input
          autoFocus
          value={search}
          placeholder="Scan or search serial, press Enter"
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault(); // must not submit the cart form
              if (status === "ready") handleScan(search);
            }
          }}
        />
        {status === "loading" && <p role="status">Loading serial numbers…</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {unavailable.length > 0 && (
          <div role="alert" className="text-sm text-destructive">
            No longer available: {unavailable.join(", ")}
            <Button type="button" variant="outline" size="sm"
              onClick={() => setPicked(picked.filter(value => available.includes(value)))}>
              Remove unavailable serials
            </Button>
          </div>
        )}

        <div className="max-h-64 space-y-1 overflow-y-auto">
          {visible.map((serial) => (
            <label
              key={serial}
              className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 hover:bg-muted"
            >
              <input
                type="checkbox"
                checked={picked.includes(serial)}
                onChange={() => toggle(serial)}
              />
              <span>{serial}</span>
            </label>
          ))}
          {status === "ready" && visible.length === 0 && (
            <p className="text-sm text-muted-foreground">
              {search ? "No serial numbers match your search." : "No serial numbers available at this location."}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={status === "loading"}
            onClick={() => { setSearch(""); setAttempt(n => n + 1); }}>
            Refresh serials
          </Button>
          <DialogClose
            render={
              <Button type="button" variant="outline">
                Cancel
              </Button>
            }
          />
          <Button
            type="button"
            disabled={status !== "ready" || picked.length === 0 || unavailable.length > 0}
            onClick={() => {
              if (onConfirm(picked) === false) return;
              setSerialDialogOpen(false);
            }}
          >
            Confirm ({picked.length})
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
