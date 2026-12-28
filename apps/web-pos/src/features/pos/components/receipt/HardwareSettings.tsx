import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { Badge } from "@/components/ui/badge.js";
import { toast } from "@/components/ui/toast.js";
import { activeDrawerConsent, useHardwareStore } from "@/hardware/deviceManager.js";
import { currentTerminalId } from "@/auth/terminalBinding";
import { usePermissions } from "@/hooks/usePermissions";
import {
  openDrawerViaTerminal,type DrawerOpenOutcome,
  getPreferredTerminalId,
  requestDrawerOpen,
  setPreferredTerminalId,
} from "@/features/hardware/public/drawer.js";
import { useTerminals } from "@/features/hardware/public/terminals.js";

/**
 * Hardware settings (Module 9): connection mode, USB printer connection
 * status, automatic drawer kick after cash sales, and a manual kick.
 * Automatic requests use a managed terminal. Unpaired USB is manual only.
 */
import api from "@/api/axios";
import {useTranslation} from "react-i18next";

export function HardwareSettings() {
  const bn=useTranslation().i18n.language?.startsWith("bn");
  const [waiting,setWaiting]=useState<DrawerOpenOutcome["waiting"]>();
  const [observe,setObserve]=useState<number>();
  const [time,clock]=useState(Date.now());
  useEffect(()=>{
    if(!waiting)return;
    const timer=setInterval(()=>clock(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[waiting]);
  const expired=!!waiting && Date.parse(waiting.expiresAt)<=time;
  async function record(opened:boolean){
    setBusy(true);
    try{
      await api.post("/hardware/commands/observe",{commandId:observe,opened});
      setObserve(undefined);
      toast.add({type:"info",description:bn?"পর্যবেক্ষণ সংরক্ষিত":"Observation recorded."});
    }catch{toast.add({type:"error",description:bn?"কমান্ড ইতিহাস দেখুন":"Check command history."});}
    finally{setBusy(false);}
  }
  const mode = useHardwareStore((s) => s.mode);
  const connected = useHardwareStore((s) => s.connected);
  const usbSupported = useHardwareStore((s) => s.usbSupported);
  const autoDrawerKick = useHardwareStore(s => !!activeDrawerConsent(s));
  const lastError = useHardwareStore((s) => s.lastError);
  const setMode = useHardwareStore((s) => s.setMode);
  const setAutoDrawerKick = useHardwareStore((s) => s.setAutoDrawerKick);
  const connect = useHardwareStore((s) => s.connect);
  const disconnect = useHardwareStore((s) => s.disconnect);
  const refresh = useHardwareStore((s) => s.refresh);
  const [busy, setBusy] = useState(false);
  const [terminalsVersion, setTerminalsVersion] = useState(0);
  const terminals = useTerminals(true);
  const paired = (terminals.data ?? []).filter(
    (t) => t.paired && t.status === "active",
  );
  const { hasPermission } = usePermissions();
  const counterId = currentTerminalId();
  const preferredId = counterId ?? getPreferredTerminalId();
  const boundDrawer = paired.find(terminal => terminal.id === counterId);
  const canAutoOpen = !window.ezposDesktop && !!boundDrawer && hasPermission("cash_drawer.open");
  const autoLabel = bn ? "নগদ বিক্রিতে স্বয়ংক্রিয়ভাবে ড্রয়ার খুলুন" : "Auto-open paired drawer on cash sales";

  useEffect(() => {
    refresh();
  }, [refresh, terminalsVersion]);

  async function onConnect() {
    setBusy(true);
    try {
      const result = await connect();
      if (result.ok) {
        setMode("usb");
        toast.add({ type: "success", description: "USB printer connected." });
      } else {
        toast.add({
          type: "error",
          description: result.error ?? "Could not connect.",
          priority: "high",
        });
      }
    } finally {
      setBusy(false);
    }
  }

  async function onKick() {
    setBusy(true);
    try {
      // Manual kick without a sale: the backend enforces
      // cash_drawer.open_without_sale on the command path.
      const reason=waiting?.reason??window.prompt(bn?"ড্রয়ার কেন খুলবেন?":"Why do you need to open the drawer?")?.trim();
      if(!reason || reason.length<4){
        if(reason) toast.add({type:"error",description:"Enter at least four characters."});
        return;
      }
      const result=waiting?await openDrawerViaTerminal(waiting.terminalId,undefined,reason,waiting.requestId)
        :await requestDrawerOpen({reason});
      setWaiting(result.waiting);
      if(result.waiting)return;
      if(result.commandId && ["completed","unknown_outcome"].includes(result.commandStatus??""))setObserve(result.commandId);
      if (result.commandStatus==="completed") {
        toast.add({type:"info",description:bn?"সংকেত পাঠানো হয়েছে। ড্রয়ার দেখুন।":"Signal sent. Check the drawer in person."});
      } else {
        toast.add({
          type: "error",
          description: result.error ?? "Drawer kick failed.",
          priority: "high",
        });
      }
      setTerminalsVersion((version) => version + 1);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2 rounded-md border bg-background p-2">
      <div className="font-semibold">Hardware</div>
      <div className="flex flex-wrap items-center gap-2">
        <span>Receipt printer</span>
        <select
          aria-label="Receipt printer"
          className="min-w-0 max-w-full rounded-md border bg-background p-1 text-xs"
          value={mode}
          onChange={(e) => setMode(e.target.value as "browser" | "usb")}
        >
          <option value="browser">Browser print</option>
          <option value="usb" disabled={!usbSupported}>
            USB thermal printer
          </option>
        </select>
        {mode === "usb" && (
          <>
            <Badge variant={connected ? "default" : "secondary"}>
              {connected ? "Connected" : "Not connected"}
            </Badge>
            {connected ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  disconnect();
                  setMode("browser");
                }}
              >
                Disconnect
              </Button>
            ) : (
              <Button size="sm" disabled={busy} onClick={() => void onConnect()}>
                Connect printer
              </Button>
            )}
          </>
        )}
      </div>
      {lastError && <div className="text-[11px] text-destructive">{lastError}</div>}
      <div className="flex flex-wrap items-center gap-2">
        <Switch
          aria-label={autoLabel}
          disabled={!canAutoOpen}
          checked={canAutoOpen && autoDrawerKick}
          onCheckedChange={setAutoDrawerKick}
        />
        <div>
          <span>{autoLabel}</span>
          <p className="text-xs text-muted-foreground">
            {window.ezposDesktop
              ? (bn ? "উইন্ডোজ সেটআপে ড্রয়ার নিয়ন্ত্রণ করুন।" : "Manage automatic opening in Windows setup.")
              : (bn ? "শুধু এই ট্যাব ও কাউন্টারে। রিলোড করলে বন্ধ হবে।" : "Only for this tab and counter. Reloading turns it off.")}
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          className="ml-auto"
          disabled={busy||expired||observe!==undefined}
          onClick={() => void onKick()}
        >
          {waiting?(bn?"অনুমোদন যাচাই করে পাঠান":"Check approval and send"):(bn?"ড্রয়ার খুলুন":"Open drawer")}
        </Button>
      </div>
      <div className="flex flex-wrap gap-2 text-sm" role="status">
        {waiting&&<>
          <p>{expired?(bn?"মেয়াদ শেষ":"Expired"):(bn?"অন্য ম্যানেজারকে হার্ডওয়্যার সেটিংসে অনুমোদন দিতে বলুন":"Ask another manager to approve in Hardware settings")} · #{waiting.terminalId} · {new Date(waiting.expiresAt).toLocaleTimeString()}</p>
          <Button type="button" disabled={busy} variant="outline" onClick={()=>setWaiting(undefined)}>{bn?"বন্ধ করুন":"Dismiss"}</Button>
        </>}
        {observe&&<>
          <p>#{observe} · {bn?"ড্রয়ার খুলেছে কি?":"Did you see the drawer open?"}</p>
          <Button type="button" disabled={busy} onClick={()=>void record(true)}>{bn?"হ্যাঁ":"Yes"}</Button>
          <Button type="button" disabled={busy} onClick={()=>void record(false)}>{bn?"না":"No"}</Button>
          <Button type="button" disabled={busy} variant="outline" onClick={()=>setObserve(undefined)}>{bn?"দেখিনি":"Did not observe"}</Button>
        </>}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted-foreground">Drawer terminal</span>
        <select
          aria-label="Drawer terminal"
          disabled={counterId !== null}
          className="min-w-0 max-w-full rounded-md border bg-background p-1 text-xs"
          value={preferredId ?? ""}
          onChange={(event) => {
            const value = event.target.value;
            setPreferredTerminalId(value === "" ? null : Number(value));
            setTerminalsVersion((version) => version + 1);
          }}
        >
          {counterId !== null && !boundDrawer && (
            <option value={counterId}>{bn ? "সংযুক্ত কাউন্টারে ড্রয়ার নেই" : "Bound counter has no active paired drawer"}</option>
          )}
          <option value="">
            {paired.length === 1
              ? `Auto — ${paired[0]!.name}`
              : paired.length === 0
                ? "None paired at this location"
                : "Auto (ambiguous — pick one)"}
          </option>
          {paired.map((terminal) => (
            <option key={terminal.id} value={terminal.id}>
              {terminal.name}
            </option>
          ))}
        </select>
        {paired.length > 0 ? (
          <Badge variant="outline">Bridge relays drawer commands</Badge>
        ) : null}
      </div>
      {paired.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {!hasPermission("cash_drawer.open")
            ? (bn ? "ড্রয়ার খোলার অনুমতি প্রয়োজন।" : "Drawer permission is required for cash sales.")
            : !boundDrawer
              ? (bn ? "শিফট শুরুর আগে এই কম্পিউটারটি পেয়ার করা কাউন্টারের সাথে যুক্ত করুন।" : "Bind this computer to a paired counter before opening a shift.")
              : (bn ? "সক্রিয় শিফটে নগদ বিক্রি নিশ্চিত হলে একবার সংকেত পাঠানো হয়।" : "One signal per confirmed cash sale on this counter’s open shift. Reprints do not open it.")}
        </p>
      )}
      <div className="text-[11px] text-muted-foreground">
        Device failures never block a sale — printing falls back to the
        browser automatically.
      </div>
    </div>
  );
}
