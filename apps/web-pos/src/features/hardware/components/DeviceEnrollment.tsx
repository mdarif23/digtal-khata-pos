import { useEffect, useState } from "react";
import api, { getBoundTerminalId } from "@/api/axios";
import { rememberStation } from "@/auth/terminalBinding";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { TerminalSummary } from "../terminals.api";
import { OfflineAccess, SeparateShifts } from "./InstalledAccess";

type Branch = { businessId: number; locationId: number };
type Preview = Branch & { business: string; location: string; targetId: number; kind: string };
type Details = Branch & { enrollmentEnabled: boolean; profile: string;
  installedCheckout?: boolean; offlineApprovals?: boolean;
  server: { id: number; status: string; generation: number; expiresAt: string } | null };
type Invitation = Branch & { code: string; expiresAt: string; kind: string };

export function StationClaim() {
  const [code, setCode] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function register() {
    setBusy(true);
    setError("");
    try {
      if (!preview) {
        const {data} = await api.post<{data:Preview}>("/devices/preview", {code});
        if (data.data.kind !== "station") throw new Error();
        setPreview(data.data);
        return;
      }
      const {businessId, locationId, targetId} = preview;
      await api.post("/devices/station", {code,businessId,locationId,terminalId:targetId}, {withCredentials:true});
      const previous = getBoundTerminalId();
      rememberStation(targetId);
      try { await api.get("/offline/session", {withCredentials:true}); }
      catch { rememberStation(previous); throw new Error(); }
      window.location.reload();
    } catch {
      setPreview(undefined);
      setError("Check your branch and browser cookies. Ask the manager for a fresh PC code and retry.");
    } finally { setBusy(false); }
  }
  return <div className="space-y-2 text-sm">
    <label>Register this browser with a PC code
      <Input autoComplete="off" placeholder="Enter the 20-character code" value={code} disabled={busy}
        onChange={e => {setCode(e.target.value.replace(/[\s-]/g,"")); setPreview(undefined); setError("");}}/></label>
    {preview && <p>{preview.business} · {preview.location} · Terminal #{preview.targetId}. Finish any pending work before switching.</p>}
    <Button type="button" disabled={busy || !/^[a-f0-9]{20}$/i.test(code)} onClick={() => void register()}>
      {preview ? "Confirm and register" : "Check destination"}</Button>
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </div>;
}

type InstalledSession = { id: number; device: string; created_at: string; last_used_at: string | null };

function MyInstalledSessions() {
  const [sessions, setSessions] = useState<InstalledSession[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function review(session?: InstalledSession) {
    if (session && !window.confirm("Sign out " + session.device + "? Pending receipts stay on the device.")) return;
    setBusy(true);
    setError("");
    try {
      if (session) await api.post("/auth/device/revoke", { sessionId: session.id });
      const result = await api.get<{ data: InstalledSession[] }>("/auth/device/sessions");
      setSessions(result.data.data);
    } catch {
      setError("Could not verify device access. Reconnect and check the list again.");
    } finally {
      setBusy(false);
    }
  }
  return <div className="space-y-2">
    <Button type="button" variant="outline" disabled={busy} onClick={() => void review()}>
      Review my installed apps
    </Button>
    {sessions && <p>These sessions belong to your account on this server. A disconnected device loses access when it reconnects or its offline permission expires.</p>}
    {sessions?.length === 0 && <p>No active installed sessions.</p>}
    {sessions?.map(session => <div className="flex flex-wrap items-center gap-2" key={session.id}>
      <span className="break-all">{session.device} · Last refresh or sign-in {new Date(session.last_used_at ?? session.created_at).toLocaleString()}</span>
      <Button type="button" disabled={busy} variant="outline" onClick={() => void review(session)}>
        Sign out session #{session.id}
      </Button>
    </div>)}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </div>;
}

export function DeviceEnrollment({ terminals, branch }: { terminals: TerminalSummary[]; branch: string }) {
  const [details, setDetails] = useState<Details>();
  const [code, setCode] = useState<Invitation>();
  const [terminalId, select] = useState(0);
  const [email, setEmail] = useState("");
  const [percent, setPercent] = useState("");
  const [confirmed, confirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void api.get<{data:Details}>("/devices").then(r => { if (active) setDetails(r.data.data); })
      .catch(() => { if (active) setError("Issuing codes requires online manager access."); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!code) return;
    const timer = window.setTimeout(() => setCode(undefined), Math.max(0,Date.parse(code.expiresAt)-Date.now()));
    return () => window.clearTimeout(timer);
  }, [code]);
  const server = details?.server;
  const pc = terminals.find(t => t.id === terminalId);
  async function act(kind: string, revoke = false) {
    const target = kind === "server" ? server?.id : terminalId;
    if (revoke && !window.confirm("Revoke " + kind + " #" + target + " at " + branch + "? Access will be blocked on the next verification.")) return;
    if (!revoke && kind === "station" &&
      !window.confirm("Before assigning this counter, check the old device for unsent receipts. Replacing it disconnects the previous device. Have you reviewed any pending work?")) return;
    setCode(undefined);
    setError("");
    setBusy(true);
    try {
      if (revoke) {
        await api.post("/devices/revoke", {kind,terminalId:target});
        window.location.reload();
      } else {
        const payload = kind === "station" ? {terminalId,confirmed:true} : kind === "staff" ? {email} :
          kind === "server" ? {budgetPercent:Number(percent)} : {confirmed};
        const result = await api.post<{data:Invitation}>("/devices/issue", {kind,...payload});
        setCode(result.data.data);
        confirm(false);
      }
    } catch (error) {
      const response = (error as { response?: { status?: number; data?: { message?: string } } }).response;
      setError(response?.status === 409 && response.data?.message ? response.data.message :
        "Unable to confirm this assignment. Verify the branch, staff eligibility and device status, then refresh and retry.");
    } finally { setBusy(false); }
  }

  return <section className="space-y-4 rounded-xl border p-4 text-sm">
    <h3 className="font-medium">Device access · {branch}</h3>
    {details&&<ol className="list-decimal space-y-1 rounded-lg border bg-muted/30 py-3 pl-8 pr-3">
      <li>{details.profile==="cloud"?
        (server?.status==="active"?"Store assigned. Verify its first sync before using offline checkout.":
        details.enrollmentEnabled?"Run the store installation check, then issue a server code for this branch.":"Server enrollment is off. Existing counter registration remains available."):
        "Confirm this is the correct store and activate the employee’s store login."}</li>
      <li>{terminals.length?"Issue a PC code for a dedicated terminal. Use it once in the Windows app or in a browser.":"Create a counter for this branch before issuing a PC code."}</li>
      {details.installedCheckout && <li>On Android, choose Phone register under this branch. As the owner, select Use my phone as a till once for a new phone.</li>}
      <li>Check the destination before registering. Pair the drawer separately, print a sample and verify the opening count.</li>
    </ol>}
    <StationClaim/>
    <MyInstalledSessions/>
    {details?.installedCheckout && <SeparateShifts/>}
    {details && <fieldset disabled={busy} className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 border-t pt-4">
        <select className="rounded-md border bg-background p-2" aria-label="Registered terminal" value={terminalId}
          disabled={busy}
          onChange={e => {select(Number(e.target.value)); setCode(undefined);}}>
          <option value={0}>Select a terminal</option>
          {terminals.map(t => <option key={t.id} value={t.id}>{t.name} (#{t.id})</option>)}
        </select>
        <Button disabled={pc?.status !== "active"} onClick={() => void act("station")}>{pc?.stationEnrolled ? "Replace PC" : "Issue PC code"}</Button>
        {pc?.stationEnrolled && <Button variant="outline" onClick={() => void act("station",true)}>Revoke PC</Button>}
        {pc?.paired && <Button variant="outline" onClick={() => void act("bridge",true)}>Revoke bridge</Button>}
      </div>
      {details.offlineApprovals && pc?.stationEnrolled && pc.status === "active" &&
        <OfflineAccess key={pc.id} terminalId={pc.id}/>}
      {details.profile === "cloud" && details.enrollmentEnabled && <div className="space-y-3 border-t pt-4">
        <h4 className="font-medium">Store server · Business #{details.businessId} / Branch #{details.locationId}</h4>
        {!server ? <>
          <label>Reserve a percentage of available stock for this branch (1–100)
            <Input type="number" min={1} max={100} value={percent} onChange={e => setPercent(e.target.value)}/></label>
          <p>Cloud orders lose access to this share. Weighed items use three decimal places. Batches require 100% and no other holds. Serial numbers stay with cloud checkout.</p>
          <Button disabled={!Number.isInteger(+percent) || +percent < 1 || +percent > 100} onClick={() => void act("server")}>Issue server code</Button>
        </> : <>
          <p>Server #{server.id} · {server.status} · Generation {server.generation} · {server.expiresAt ? "Expires " + new Date(server.expiresAt).toLocaleString() : "Legacy assignment"}</p>
          <label className="flex items-start gap-2"><input type="checkbox" checked={confirmed} onChange={e => confirm(e.target.checked)}/>
            I stopped and isolated the old server and reconciled its pending work.</label>
          <div className="flex flex-wrap gap-2">
            {server.status === "active" ? <>
              <Button disabled={!confirmed} onClick={() => void act("rotate")}>Rotate on this server</Button>
              <Button variant="outline" onClick={() => void act("server",true)}>Revoke server</Button>
            </> : <Button disabled={!confirmed} onClick={() => void act("replace")}>Issue replacement code</Button>}
          </div>
          {server.status === "active" && <div className="space-y-2 border-t pt-3">
            <label>Staff work email<Input type="email" value={email} onChange={e => {setEmail(e.target.value);setCode(undefined);}}/></label>
            <p>Managers issue their own code. Activate at the store for 24 hours of local access.</p>
            <Button disabled={!email.includes("@")} onClick={() => void act("staff")}>Issue staff code</Button>
          </div>}
        </>}
      </div>}
    </fieldset>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {code && <div role="status" className="space-y-2 rounded-md bg-muted p-3">
      <p>One-time {code.kind} code · Business ID {code.businessId} · Location ID {code.locationId}
        {code.kind === "station" && <> · Terminal ID {terminalId}</>}</p>
      <strong className="block break-all font-mono text-lg tracking-wider">{code.code}</strong>
      <p>Expires {new Date(code.expiresAt).toLocaleTimeString()}. Share privately with the intended recipient.</p>
      <Button size="sm" variant="outline" onClick={() => setCode(undefined)}>Hide code</Button>
    </div>}
  </section>;
}
