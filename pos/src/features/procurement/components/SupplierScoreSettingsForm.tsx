import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { saveSupplierScoreSettings, scoreLabels, type ScoreDimension, type ScoreSettings } from "../api/supplierPerformance.api";

export function SupplierScoreSettingsForm({ settings, refresh }: { settings: ScoreSettings; refresh: () => Promise<unknown> }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const keys = Object.keys(scoreLabels) as ScoreDimension[];
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const weights = Object.fromEntries(keys.map((key) => [key, Number(fields.get(key))])) as ScoreSettings["weights"];
    if (Object.values(weights).reduce((sum, value) => sum + value, 0) !== 100) {
      setError("Scorecard weights must total 100%.");
      return;
    }
    setSaving(true);
    setSaved(false);
    setError("");
    try {
      await saveSupplierScoreSettings({
        weights, revision: settings.revision, lateToleranceDays: Number(fields.get("tolerance")),
        targetPaymentDays: Number(fields.get("paymentDays")), targetAdvancePercent: Number(fields.get("advance")),
      });
      setSaved(true);
      await refresh();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }
  return <details className="rounded-md border p-3">
    <summary className="cursor-pointer text-sm font-medium">Business scorecard settings</summary>
    <form className="mt-3 space-y-3" onSubmit={(event) => void submit(event)}>
      <fieldset key={settings.revision} disabled={saving} className="space-y-3">
        <div className="grid gap-2 sm:grid-cols-3">
          {keys.map((key) => <label key={key} className="grid gap-1 text-sm">{scoreLabels[key]} weight (%)
            <Input name={key} type="number" min={0} max={100} defaultValue={settings.weights[key]} required />
          </label>)}
          <label className="grid gap-1 text-sm">Late tolerance (calendar days)<Input name="tolerance" type="number" min={0} max={14} defaultValue={settings.lateToleranceDays} required /></label>
          <label className="grid gap-1 text-sm">Target payment term (days)<Input name="paymentDays" type="number" min={1} max={365} defaultValue={settings.targetPaymentDays} required /></label>
          <label className="grid gap-1 text-sm">Target maximum advance (%)<Input name="advance" type="number" min={0} max={100} defaultValue={settings.targetAdvancePercent} required /></label>
        </div>
        <Button type="submit" size="sm">{saving ? "Saving…" : "Save scorecard settings"}</Button>
      </fieldset>
      {saved && <p role="status" className="text-sm">Settings saved.</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </form>
  </details>;
}
