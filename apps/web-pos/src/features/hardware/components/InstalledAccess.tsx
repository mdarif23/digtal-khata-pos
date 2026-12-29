import { useEffect, useState } from "react";
import api from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";

type Policy = { data: { allowMultipleDrawerSessions: boolean } };

export function SeparateShifts() {
  const [enabled, setEnabled] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void api.get<Policy>("/pos-settings", { signal: controller.signal })
      .then(r => setEnabled(r.data.data.allowMultipleDrawerSessions))
      .catch(() => { if (!controller.signal.aborted) setError("Could not read the shop’s shift policy."); });
    return () => controller.abort();
  }, []);
  async function change(next: boolean) {
    setBusy(true);
    setError("");
    try {
      const result = await api.patch<Policy>("/pos-settings", { allowMultipleDrawerSessions: next });
      setEnabled(result.data.data.allowMultipleDrawerSessions);
    } catch {
      setError("Could not confirm the change. Check settings access and reload before trying again.");
      setEnabled(undefined);
    } finally { setBusy(false); }
  }
  return <div className="space-y-1 border-t pt-4">
    <div className="flex items-center justify-between gap-4">
      <label htmlFor="separate-shifts">Allow the same cashier to use separate registers</label>
      <Switch id="separate-shifts" disabled={enabled === undefined || busy}
        checked={enabled === true} onCheckedChange={value => void change(value)} />
    </div>
    <p className="text-muted-foreground">Applies to this shop. Each device needs its own terminal, register and cash count.</p>
    {error && <p role="alert">{error}</p>}
  </div>;
}

type Access = { terminalId: number; shiftId: number; cashierId: number; expires: string | null };

export function OfflineAccess({terminalId}: {terminalId: number}) {
  const [access, setAccess] = useState<Access>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function change(action: "check" | "allow" | "stop") {
    setBusy(true);
    setError("");
    try {
      const result = await api.post<{data: Access}>("/devices/offline-access",
        { terminalId, action, ...(action === "check" ? {} : {shiftId: access?.shiftId}) });
      setAccess(result.data.data);
    } catch {
      setAccess(undefined);
      setError("Could not confirm access. Check that this installed till has an open BDT shift and you are the shop owner.");
    } finally { setBusy(false); }
  }
  return <div className="space-y-2">
    <Button disabled={busy} variant="outline" onClick={() => void change("check")}>Check offline cash access</Button>
    {access && <div className="space-y-2 rounded-md bg-muted p-3">
      <p role="status">Terminal #{access.terminalId} · Shift #{access.shiftId} · Cashier #{access.cashierId} · {access.expires
        ? "Approved until " + new Date(access.expires).toLocaleString() : "No active approval"}</p>
      <p>Approval lets this cashier reserve baskets on this device while online for up to four hours. Each reserved basket can be paid once offline. Stopping approval leaves existing reservations and payments protected.</p>
      <Button disabled={busy} onClick={() => void change(access.expires ? "stop" : "allow")}>
        {access.expires ? "Stop new reservations" : "Allow offline cash for up to 4 hours"}
      </Button>
    </div>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
