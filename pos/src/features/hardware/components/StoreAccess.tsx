import { useEffect, useState, type FormEvent } from "react";
import { publicApi,resumePreparedCounter,onStoreServer } from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Profile = { profile: string; ready: boolean; businessId: number; locationId: number };

export function StoreAccess({onResume}:{onResume?:()=>void}={}) {
  const [offline,setOffline]=useState(false);
  const [phrase,setPhrase]=useState("");
  const [store, setStore] = useState<Profile>();
  const [setup, setSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    void publicApi.get<Profile>("/store/profile",{timeout:4000}).then(({data}) => {
      if (data.profile === "store" && data.ready) setStore(data);
      else setError("This server is unavailable for store sign-in. Ask your manager to verify the connection.");
    }).catch((err) => {setOffline(!err.response&&onStoreServer());setError("Cannot reach the store server. Check the local network and retry.");});
  }, []);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !store) return;
    const values = new FormData(e.currentTarget);
    const login = { email: String(values.get("email")).trim(), password: String(values.get("password")) };
    setBusy(true);
    setError("");
    let activated = false;
    try {
      if (setup) {
        await publicApi.post("/devices/staff", { ...login, code: values.get("code") });
        activated = true;
        setSetup(false);
      }
      await publicApi.post("/auth/login", login, {withCredentials:true});
      window.location.replace("/");
    } catch {
      setError(setup && !activated ? "Check the code, email and internet connection. Ask your manager for a new code if needed." :
        "Check your store password. If access has expired, renew it with a new staff code.");
    } finally { setBusy(false); }
  }

  return <main className="grid min-h-screen place-items-center bg-muted/40 p-6">
    <form className="w-full max-w-sm space-y-4 rounded-xl border bg-background p-6 shadow-sm" onSubmit={submit}>
      <h1 className="text-xl font-semibold">{setup ? "Set up store access" : "Sign in to ezPos"}</h1>
      {store && <>
        <p className="text-sm">Business #{store.businessId} · Branch #{store.locationId}</p>
        <p className="text-sm text-muted-foreground">{setup ?
          "Use your manager’s staff code and a separate store password. Access lasts 24 hours. Setup requires internet." :
          "Use your store password. You can work while the internet is down if this server is ready."}</p>
        <label className="block text-sm">Work email<Input required name="email" type="email" autoComplete="username"/></label>
        {setup && <label className="block text-sm">Staff code<Input required name="code" autoComplete="one-time-code" pattern="[a-fA-F0-9]{20}"/></label>}
        <label className="block text-sm">{setup ? "New store password (12 or more characters)" : "Store password"}
          <Input key={String(setup)} required name="password" type="password" minLength={12} maxLength={128}
            autoComplete={setup ? "new-password" : "current-password"}/></label>
        <Button className="w-full" disabled={busy} type="submit">{busy ? "Verifying…" : setup ? "Activate and sign in" : "Sign in"}</Button>
        <Button type="button" variant="outline" className="w-full" disabled={busy} onClick={() => {setSetup(!setup); setError("");}}>
          {setup ? "Back to sign-in" : "Set up or renew access"}</Button>
      </>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {offline&&onResume&&<>
        <label>Prepared offline counter · অফলাইন কাউন্টার
          <Input type="password" autoComplete="off" placeholder="Offline passphrase" value={phrase} onChange={e=>setPhrase(e.target.value)}/>
        </label>
        <Button type="button" disabled={busy||phrase.length<16} onClick={async()=>{
          setBusy(true);
          try{await resumePreparedCounter(phrase);window.history.replaceState(null,"","/");onResume();}
          catch{setError("Check the passphrase, assignment and expiry. Reconnect if the server is available.");}
          finally{setBusy(false);setPhrase("");}
        }}>Resume cash only · শুধু নগদ</Button>
      </>}
      {!store && error && <Button type="button" onClick={() => window.location.reload()}>Retry</Button>}
    </form>
  </main>;
}
