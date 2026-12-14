import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import api from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { AssistantEvidence, AssistantNotes, scopeLabel } from "./AssistantEvidence";
import { assistantError, type AssistantNote, type Evidence, type Period, type ResolvedScope } from "./assistant.api";

const cadences = ["daily", "weekly", "monthly"] as const;
type Cadence = typeof cadences[number];
type Settings = { enabled: boolean; time: string; language: "en" | "bn"; cadences: Cadence[];
  salesDropPercent: number | null; scope: ResolvedScope };
type Review = { results: Evidence[]; notes: AssistantNote[] };
const selectClass = "h-9 rounded-md border bg-background px-2";

export function AssistantReview({ tenantKey, scope, names, initial, initialDates, onClose }: { tenantKey: string; scope: ResolvedScope | undefined;
  names: ReadonlyMap<number, string>; initial: string; initialDates: Period | undefined; onClose(): void }) {
  const settings = useQuery({ queryKey: ["assistant-briefing-preferences", tenantKey], gcTime: 0, retry: false,
    queryFn: async ({ signal }) => (await api.get<{ data: Settings | null }>("/ai/briefing-preferences", { signal })).data.data });
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
      <DialogHeader><DialogTitle>Business reviews</DialogTitle>
        <DialogDescription>Review closed periods and configure in-app briefings and sales alerts.</DialogDescription></DialogHeader>
      {settings.isPending && <p role="status">Loading review preferences…</p>}
      {settings.isError && <p role="alert">Unable to load review preferences.</p>}
      {settings.isSuccess && <ReviewForm names={names} scope={scope} saved={settings.data} initial={initial} initialDates={initialDates} />}
    </DialogContent>
  </Dialog>;
}

function ReviewForm({ names, scope, saved, initial, initialDates }: { names: ReadonlyMap<number, string>; scope: ResolvedScope | undefined;
  saved: Settings | null; initial: string; initialDates: Period | undefined }) {
  const [period, setPeriod] = useState<Cadence | "custom">(initialDates ? "custom" : cadences.find((item) => item === initial) ?? "daily");
  const [dates, setDates] = useState<Period>(initialDates ?? { from: "", to: "" });
  const [language, setLanguage] = useState<Settings["language"]>(saved?.language ?? "en");
  const [enabled, setEnabled] = useState(saved?.enabled ?? false);
  const [time, setTime] = useState(saved?.time ?? "08:00");
  const [deliver, setDeliver] = useState<Cadence[]>(saved?.cadences ?? ["daily"]);
  const [threshold, setThreshold] = useState(saved?.salesDropPercent?.toString() ?? "");
  const [useSaved, setUseSaved] = useState(Boolean(saved && initial !== "new" && !initialDates));
  const effectiveScope = useSaved ? saved?.scope : scope;
  const review = useMutation({ mutationFn: async () => (await api.post<{ data: Review }>("/ai/reviews",
    { period: period === "custom" ? dates : period, language, scope: effectiveScope })).data.data });
  const save = useMutation({ mutationFn: async () => api.put("/ai/briefing-preferences", { enabled, time, language, cadences: deliver,
    salesDropPercent: threshold ? Number(threshold) : null, scope: effectiveScope }) });

  return <div className="space-y-4 text-sm">
    {saved && scope && <label className="flex items-center gap-2"><input type="checkbox" checked={useSaved} onChange={(e) => setUseSaved(e.target.checked)} />Use saved briefing scope</label>}
    {effectiveScope && <p>{scopeLabel(effectiveScope, names)}</p>}
    <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); review.mutate(); }}>
      <label className="grid gap-1">Period<select className={selectClass} value={period} onChange={(e) => setPeriod(e.target.value as typeof period)}>
        <option value="daily">Yesterday</option><option value="weekly">Last week</option><option value="monthly">Last month</option><option value="custom">Custom dates</option>
      </select></label>
      {period === "custom" && <><label className="grid gap-1">From<Input type="date" required value={dates.from} onChange={(e) => setDates({ ...dates, from: e.target.value })} /></label>
        <label className="grid gap-1">To<Input type="date" required value={dates.to} onChange={(e) => setDates({ ...dates, to: e.target.value })} /></label></>}
      <label className="grid gap-1">Language<select className={selectClass} value={language} onChange={(e) => setLanguage(e.target.value as Settings["language"])}>
        <option value="en">English</option><option value="bn">বাংলা</option>
      </select></label>
      <Button type="submit" disabled={!effectiveScope || review.isPending}>Generate review</Button>
    </form>
    {review.isError && <p role="alert">{assistantError(review.error, "Unable to generate this review.")}</p>}
    {review.data && <div className="space-y-2">
      <AssistantNotes notes={review.data.notes} results={review.data.results} requestId="business-review" />
      {review.data.results.map((evidence, index) => <AssistantEvidence evidence={evidence} names={names} key={evidence.metric} id={`assistant-business-review-${index}`} />)}
    </div>}
    <form className="space-y-3 rounded-lg border p-3" onSubmit={(event) => { event.preventDefault(); save.mutate(); }}>
      <label className="flex items-center gap-2"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />Enable in-app delivery</label>
      <div className="flex flex-wrap gap-3">
        <label className="grid gap-1">Business local time<Input type="time" required value={time} onChange={(e) => setTime(e.target.value)} /></label>
        <label className="grid gap-1">Sales drop alert (%)<Input type="number" min={1} max={100} value={threshold} onChange={(e) => setThreshold(e.target.value)} /></label>
      </div>
      <div className="flex flex-wrap gap-3">{cadences.map((cadence) => <label key={cadence} className="flex items-center gap-1 capitalize">
        <input type="checkbox" checked={deliver.includes(cadence)} onChange={(e) => setDeliver(e.target.checked ? [...deliver, cadence] : deliver.filter((item) => item !== cadence))} />{cadence}
      </label>)}</div>
      <Button type="submit" variant="outline" disabled={!effectiveScope || save.isPending}>Save delivery preferences</Button>
      {save.isSuccess && <p role="status">Delivery preferences saved.</p>}
      {save.isError && <p role="alert">{assistantError(save.error, "Unable to save delivery preferences.")}</p>}
    </form>
  </div>;
}
