import { useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { cashRiskHorizons } from "../finance.cashRisk.api";
import { movementNames, type SavedScenario, type ScenarioAssumptions, type ScenarioMovement, type ScenarioPreview, type ScenarioRequest } from "../finance.scenario.api";

const selectClass = "min-h-9 rounded-md border border-input bg-background px-2 text-sm";
const assumptions: ScenarioAssumptions = { salesChangePercent: 0, collectionShiftDays: 0, settlementDelayDays: 0, movements: [], supplierReschedules: [] };
type Payable = ScenarioPreview["supplierPayments"][number];

export function ScenarioInputs({ data, saved, running, onRun, salesChange = 0 }: {
  data: ScenarioPreview; saved: SavedScenario[]; running: boolean; onRun: (request: ScenarioRequest) => void;
  salesChange?: number;
}) {
  const [horizon, setHorizon] = useState(data.horizon);
  const [draft, setDraft] = useState({ ...assumptions, salesChangePercent: salesChange });
  const [selected, setSelected] = useState<number[]>([]);
  const [movementKeys, setMovementKeys] = useState<number[]>([]);
  const movementKey = useRef(0);
  const [supplier, setSupplier] = useState("");
  const [agreedDate, setAgreedDate] = useState("");
  const selectedPayable = data.supplierPayments.find((row) => row.id === supplier);

  function updateMovement(index: number, update: Partial<ScenarioMovement>) {
    setDraft((old) => ({ ...old, movements: old.movements.map((row, i) => i === index ? { ...row, ...update } : row) }));
  }

  function addSupplierDate(payable: Payable) {
    setDraft((old) => ({ ...old, supplierReschedules: [...old.supplierReschedules, { id: payable.id, originalDate: payable.date, agreedDate }] }));
    setAgreedDate("");
    setSupplier("");
  }

  function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onRun({ horizon, savedIds: selected, currency: data.currency, custom: draft });
  }

  return <Card><CardHeader><CardTitle>Custom assumptions</CardTitle></CardHeader><CardContent>
    <form className="space-y-5" onSubmit={run}>
      <fieldset disabled={running} className="space-y-5">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="grid content-start gap-1 text-sm">Comparison horizon
            <select value={horizon} className={selectClass} onChange={(event) => setHorizon(event.target.value as ScenarioRequest["horizon"])}>
              {cashRiskHorizons.map((days) => <option key={days} value={days}>{days} days</option>)}
            </select>
          </label>
          <label className="grid content-start gap-1 text-sm">Projected cash sales change (%)
            <Input type="number" min={-100} max={500} value={draft.salesChangePercent} required
              onChange={(event) => setDraft({ ...draft, salesChangePercent: Number(event.target.value) })} />
          </label>
          <label className="grid content-start gap-1 text-sm">Customer collection shift (days)
            <Input type="number" min={-90} max={90} value={draft.collectionShiftDays} required
              onChange={(event) => setDraft({ ...draft, collectionShiftDays: Number(event.target.value) })} />
            <span className="text-muted-foreground">Use a negative number for earlier collections.</span>
          </label>
          <label className="grid content-start gap-1 text-sm">Settlement delay (days)
            <Input type="number" min={0} max={90} value={draft.settlementDelayDays} required
              onChange={(event) => setDraft({ ...draft, settlementDelayDays: Number(event.target.value) })} />
          </label>
        </div>
        <div className="space-y-2">
          <h3 className="font-medium">Hypothetical cash movements</h3>
          {draft.movements.map((row, index) => <div key={movementKeys[index]} className="grid items-end gap-2 rounded-md border p-3 sm:grid-cols-2 lg:grid-cols-[1.3fr_1fr_1fr_1.2fr_auto]">
            <label className="grid gap-1 text-sm">Movement type
              <select className={selectClass} value={row.kind} onChange={(event) => updateMovement(index, { kind: event.target.value as ScenarioMovement["kind"] })}>
                {Object.entries(movementNames).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
              </select>
            </label>
            <label className="grid gap-1 text-sm">Cash date<Input type="date" min={data.from} required value={row.date}
              onChange={(event) => updateMovement(index, { date: event.target.value })} /></label>
            <label className="grid gap-1 text-sm">Amount ({data.currency})<Input inputMode="decimal" required pattern="[0-9]{1,12}(\.[0-9]{1,2})?"
              value={row.amount} onChange={(event) => updateMovement(index, { amount: event.target.value })} /></label>
            <label className="grid gap-1 text-sm">Note<Input maxLength={120} value={row.note}
              onChange={(event) => updateMovement(index, { note: event.target.value })} /></label>
            <Button variant="ghost" aria-label={`Remove movement ${index + 1}`} onClick={() => {
              setDraft({ ...draft, movements: draft.movements.filter((_, i) => i !== index) });
              setMovementKeys(movementKeys.filter((_, i) => i !== index));
            }}>Remove</Button>
          </div>)}
          <Button variant="outline" disabled={draft.movements.length >= 30} onClick={() => {
            setDraft({ ...draft, movements: [...draft.movements, { kind: "equipment", date: data.from, amount: "", note: "" }] });
            setMovementKeys([...movementKeys, movementKey.current++]);
          }}>Add cash movement</Button>
        </div>
        <details className="space-y-2 rounded-md border p-3 text-sm">
          <summary className="cursor-pointer font-medium">Supplier-agreed payment dates</summary>
          {data.supplierPayments.length === 0 ? <p className="text-muted-foreground">No confirmed supplier payments in the current comparison window.</p> :
            <div className="grid items-end gap-2 sm:grid-cols-[minmax(0,2fr)_1fr_auto]">
              <label className="grid gap-1">Supplier payment
                <select value={supplier} className={selectClass} onChange={(event) => { setSupplier(event.target.value); setAgreedDate(""); }}>
                  <option value="">Select payment</option>
                  {data.supplierPayments.filter((row) => !draft.supplierReschedules.some((change) => change.id === row.id)).map((row) =>
                    <option key={row.id} value={row.id}>{row.title} · {row.reference} · {row.date} · {data.currency} {row.amount}</option>)}
                </select>
              </label>
              <label className="grid gap-1">Agreed later date<Input type="date" disabled={!selectedPayable} value={agreedDate}
                onChange={(event) => setAgreedDate(event.target.value)} /></label>
              <Button variant="outline" disabled={!selectedPayable || agreedDate <= selectedPayable.date || draft.supplierReschedules.length >= 20}
                onClick={() => { if (selectedPayable) addSupplierDate(selectedPayable); }}>Use agreed date</Button>
            </div>}
          {draft.supplierReschedules.length > 0 && <ul className="space-y-1">
            {draft.supplierReschedules.map((row) => <li key={row.id} className="flex items-center gap-2">
              {data.supplierPayments.find(({ id }) => id === row.id)?.title ?? row.id} · {row.originalDate} → {row.agreedDate}
              <Button size="sm" variant="ghost" onClick={() => setDraft({ ...draft, supplierReschedules: draft.supplierReschedules.filter(({ id }) => id !== row.id) })}>Remove date</Button>
            </li>)}
          </ul>}
        </details>
        {saved.length > 0 && <fieldset className="space-y-2 rounded-md border p-3 text-sm">
          <legend className="px-1 font-medium">Compare saved scenarios (up to three)</legend>
          {saved.map((row) => <label key={row.id} className="flex items-center gap-2">
            <input type="checkbox" checked={selected.includes(row.id)}
              disabled={row.currency !== data.currency || (!selected.includes(row.id) && selected.length >= 3)}
              onChange={(event) => setSelected(event.target.checked ? [...selected, row.id] : selected.filter((id) => id !== row.id))} />
            {row.name} · {row.currency} · {row.horizon} days when saved
          </label>)}
        </fieldset>}
        {selectedPayable && <p className="text-sm text-muted-foreground">Apply the agreed date or clear the selected supplier payment before comparing.</p>}
        <Button type="submit" disabled={Boolean(selectedPayable)}>Compare scenarios</Button>
      </fieldset>
    </form>
  </CardContent></Card>;
}
