import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useSessionStore } from "@/auth/sessionStore";
import { usePermissions } from "@/hooks/usePermissions";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { formatDateTime } from "@/lib/format";

export const detectionSeverities = ["info", "low", "medium", "high", "critical"] as const;
export type Severity = (typeof detectionSeverities)[number];
export type RuleDefinition = { id: string; name: string; unit: "BDT" | "units" | "percent"; threshold: number; severity: Severity; limitation: string };
export type RuleSettings = { threshold: number; severity: Severity; minimumSamples: number; days: number; includeApproved: boolean; cooldownMinutes: number; notify: boolean };
type RuleConfig = {
  id: number; ruleKey: string; locationId: number | null; enabled: boolean; effectiveAt: string; revision: number;
  settings: RuleSettings; reviewedCount: number; falsePositives: number; reviewThreshold: boolean;
};

const selectStyle = "w-full rounded-md border border-input bg-background p-2 text-sm";
const defaultSettings = (rule: RuleDefinition): RuleSettings => ({
  threshold: rule.threshold, severity: rule.severity, minimumSamples: 30, days: 7, includeApproved: true, cooldownMinutes: 1440, notify: false,
});

export function DetectionRuleSettings({ definitions, scopeKey }: { definitions: RuleDefinition[]; scopeKey: string }) {
  const locations = useSessionStore((state) => state.locations);
  const { hasPermission } = usePermissions();
  const canSetBusinessDefault = hasPermission("*");
  const [key, setKey] = useState(definitions[0]?.id ?? "");
  const [branch, setBranch] = useState(canSetBusinessDefault ? "" : String(locations[0]?.id ?? ""));
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const client = useQueryClient();
  const configs = useQuery({
    queryKey: ["loss-prevention", scopeKey, "configs"],
    queryFn: async () => (await api.get<{ data: RuleConfig[] }>("/loss-prevention/rule-configurations")).data.data,
  });
  const rule = definitions.find((item) => item.id === key);
  const locationId = branch ? Number(branch) : null;
  const config = configs.data?.find((item) => item.locationId === locationId && item.ruleKey === key);
  const inherited = locationId === null ? undefined : configs.data?.find((item) => item.locationId === null && item.ruleKey === key);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!rule) return;
    const values = new FormData(event.currentTarget);
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      await api.put(`/loss-prevention/rule-configurations/${rule.id}`, {
        locationId, enabled: values.has("enabled"), expectedRevision: config?.revision ?? 0,
        settings: {
          threshold: Number(values.get("threshold")), severity: values.get("severity"),
          days: Number(values.get("days") ?? 7), minimumSamples: Number(values.get("minimumSamples") ?? 30),
          includeApproved: values.has("includeApproved"), cooldownMinutes: Number(values.get("cooldownMinutes")), notify: values.has("notify"),
        },
      });
      await client.invalidateQueries({ queryKey: ["loss-prevention", scopeKey] });
      setSaved(true);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally { setSaving(false); }
  }

  if (configs.isPending) return <p role="status">Loading rule settings…</p>;
  if (configs.isError) return <p role="alert">Unable to load rule settings.</p>;
  if (!rule || (!canSetBusinessDefault && !locations.length)) return <p>No rules and locations are available to configure.</p>;
  const settings = config?.settings ?? inherited?.settings ?? defaultSettings(rule);
  return <section className="max-w-3xl space-y-4 rounded-lg border p-4">
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="text-sm">Rule
        <select className={selectStyle} value={key} onChange={(event) => { setKey(event.target.value); setSaved(false); setError(""); }}>
          {definitions.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      <label className="text-sm">Scope
        <select className={selectStyle} value={branch} onChange={(event) => { setBranch(event.target.value); setSaved(false); setError(""); }}>
          {canSetBusinessDefault && <option value="">Business default</option>}
          {locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
        </select>
      </label>
    </div>
    <p className="text-sm text-muted-foreground">{rule.limitation}</p>
    {inherited && !config && <p className="text-sm">This branch inherits the business rule. Saving creates a branch override.</p>}
    {config && <p className="text-sm">Revision {config.revision} · Effective {formatDateTime(config.effectiveAt)}</p>}
    {config && config.reviewedCount > 0 && <p className={config.reviewThreshold ? "text-sm text-warning" : "text-sm text-muted-foreground"}>
      {config.falsePositives} false positives out of {config.reviewedCount} completed reviews in 30 days.
      {config.reviewThreshold && " Review this rule’s threshold and approval filter."}
    </p>}
    <form key={`${rule.id}:${locationId}:${config?.revision ?? inherited?.revision ?? 0}`} className="space-y-4 text-sm" onSubmit={(event) => { void save(event); }}>
      <div className="grid gap-3 sm:grid-cols-2">
        <label>Threshold ({rule.unit})<Input required name="threshold" type="number" min="0.0001" step="any"
          max={rule.unit === "percent" ? 100 : 1_000_000_000} defaultValue={settings.threshold} /></label>
        <label>Base severity<select name="severity" className={selectStyle} defaultValue={settings.severity}>
          {detectionSeverities.map((severity) => <option key={severity} value={severity}>{severity}</option>)}
        </select></label>
        <label>Cooldown after closing (minutes)<Input required name="cooldownMinutes" type="number" min={1} max={43_200} defaultValue={settings.cooldownMinutes} /></label>
        {rule.unit === "percent" && <>
          <label>Lookback (days)<Input required name="days" type="number" min={1} max={30} defaultValue={settings.days} /></label>
          <label>Minimum checkout sample<Input required name="minimumSamples" type="number" min={1} max={100_000} defaultValue={settings.minimumSamples} /></label>
        </>}
      </div>
      <label className="flex gap-2"><input type="checkbox" name="enabled" defaultChecked={config?.enabled ?? inherited?.enabled ?? false} /> Enable background evaluation</label>
      <label className="flex gap-2"><input type="checkbox" name="includeApproved" defaultChecked={settings.includeApproved} /> Include approved activity</label>
      <label className="flex gap-2"><input type="checkbox" name="notify" defaultChecked={settings.notify} /> Notify when an alert opens or its priority rises</label>
      <Button type="submit" disabled={saving}>Save rule</Button>
      {saved && <p role="status">Rule saved.</p>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </form>
  </section>;
}
