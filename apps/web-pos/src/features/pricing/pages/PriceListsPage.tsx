import { useDeferredValue, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { PageContainer } from "@/components/common/PageContainer";
import { PageHeader } from "@/components/common/PageHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePermissions } from "@/hooks/usePermissions";
import { extractApiError } from "../components/RuleDialog";

type Channel = "pos" | "custom_storefront" | "woocommerce";
type Rule = {
  productId: number | null; variantId: number | null; categoryId: number | null; brandId: number | null;
  minQuantity: number; maxQuantity: number | null;
  method: "fixed" | "amount" | "percentage" | "markup" | "margin"; value: number;
};
type Assignment = {
  customerId: number | null; groupId: number | null; locationId: number | null; channel: Channel | null;
};
type PriceList = {
  id?: number; revision?: number; name: string; kind: "retail" | "wholesale";
  priority: number; isActive: boolean; assignments: Assignment[]; rules: Rule[];
};
const ruleScopes = { variantId: "variant", productId: "product", categoryId: "category", brandId: "brand" } as const;
type RuleScope = keyof typeof ruleScopes;
type OptionKey = (typeof ruleScopes)[RuleScope] | "customer" | "group" | "location";
type Option = { id: number; label: string };
const blankAssignment: Assignment = { customerId: null, groupId: null, locationId: null, channel: null };
const blankRule: Rule = {
  variantId: null, productId: null, categoryId: null, brandId: null,
  minQuantity: 0, maxQuantity: null, method: "fixed", value: 0,
};
const blankList: PriceList = {
  name: "", kind: "retail", priority: 0, isActive: true, assignments: [blankAssignment], rules: [blankRule],
};
const methods: Record<Rule["method"], string> = {
  fixed: "Fixed price", amount: "Amount adjustment", percentage: "Percentage adjustment",
  markup: "Landed-cost markup", margin: "Target gross margin",
};
const channels: Record<Channel, string> = { pos: "POS", custom_storefront: "Storefront", woocommerce: "WooCommerce catalog export" };
const control = "h-9 w-full rounded-md border bg-background px-2 text-sm";
const listKey = ["pricing", "price-lists"];

function OptionSelect({ label, options, value, onChange, empty = "Any" }: {
  label: string; options: Option[] | undefined; value: number | null;
  onChange: (value: number | null) => void; empty?: string;
}) {
  return (
    <label className="space-y-1 text-sm">
      <span>{label}</span>
      <select className={control} value={value ?? ""} onChange={(e) => onChange(Number(e.target.value) || null)}>
        <option value="">{empty}</option>
        {value != null && !options?.some((option) => option.id === value) && <option value={value}>Selected #{value}</option>}
        {options?.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select>
    </label>
  );
}

export function PriceListsPage() {
  const { hasPermission } = usePermissions();
  const canManage = hasPermission("pricing.manage");
  const client = useQueryClient();
  const [draft, setDraft] = useState<PriceList | null>(null);
  const [scopeChoices, setScopeChoices] = useState<Record<number, RuleScope>>({});
  const [search, setSearch] = useState("");
  const term = useDeferredValue(search.trim());
  const lists = useQuery({
    queryKey: listKey,
    queryFn: async () => (await api.get<{ data: PriceList[] }>("/pricing/price-lists")).data.data,
  });
  const options = useQuery({
    queryKey: [...listKey, "options", term],
    queryFn: async () => (await api.get<{ data: Record<OptionKey, Option[]> }>("/pricing/price-lists/options", { params: { search: term } })).data.data,
    enabled: canManage && draft != null,
    placeholderData: (previous) => previous,
  });
  const save = useMutation({
    mutationFn: async (list: PriceList) => list.id == null
      ? api.post("/pricing/price-lists", list)
      : api.put(`/pricing/price-lists/${list.id}`, list),
    onSuccess: async () => {
      setDraft(null);
      await client.invalidateQueries({ queryKey: listKey });
    },
  });

  function open(list: PriceList) {
    save.reset();
    setScopeChoices({});
    setSearch("");
    setDraft(list);
  }
  function editRule(index: number, patch: Partial<Rule>) {
    setDraft((old) => old && { ...old, rules: old.rules.map((row, i) => i === index ? { ...row, ...patch } : row) });
  }
  function editAssignment(index: number, patch: Partial<Assignment>) {
    setDraft((old) => old && { ...old, assignments: old.assignments.map((row, i) => i === index ? { ...row, ...patch } : row) });
  }

  return (
    <PageContainer>
      <PageHeader title="Price lists" description="Set retail and wholesale prices for selected customers, locations, and channels." />
      {draft == null ? (
        <div className="space-y-3">
          {canManage && <Button onClick={() => open(blankList)}>New price list</Button>}
          {lists.isPending && <p role="status">Loading price lists…</p>}
          {lists.isError && <p role="alert">{extractApiError(lists.error, "Could not load price lists.")}</p>}
          {lists.data?.length === 0 && <p className="text-sm text-muted-foreground">No price lists yet.</p>}
          {lists.data?.map((list) => (
            <div key={list.id} className="flex flex-wrap items-center justify-between gap-4 rounded-lg border bg-card p-4">
              <div>
                <div className="font-medium">{list.name}</div>
                <div className="text-sm text-muted-foreground capitalize">{list.kind} · {list.isActive ? "Active" : "Inactive"} · {list.rules.length} rules</div>
              </div>
              <Button variant="outline" onClick={() => open(list)}>{canManage ? "Edit" : "View"}</Button>
            </div>
          ))}
        </div>
      ) : (
        <form className="space-y-5 rounded-lg border bg-card p-4" onSubmit={(e) => { e.preventDefault(); save.mutate(draft); }}>
          <fieldset disabled={!canManage || save.isPending} className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="space-y-1 text-sm">Name
                <Input required maxLength={80} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              </label>
              <label className="space-y-1 text-sm">List type
                <select className={control} value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as PriceList["kind"] })}>
                  <option value="retail">Retail</option><option value="wholesale">Wholesale</option>
                </select>
              </label>
              <label className="space-y-1 text-sm">Priority
                <Input type="number" required min={-10000} max={10000} value={draft.priority} onChange={(e) => setDraft({ ...draft, priority: Number(e.target.value) })} />
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={draft.isActive} onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })} /> Active
              </label>
              {canManage && <label className="space-y-1 text-sm sm:col-span-2">Search assignment and product options
                <Input type="search" value={search} maxLength={80} onChange={(e) => setSearch(e.target.value)} />
              </label>}
            </div>
            {options.isError && <p role="alert">Could not load assignment and product options.</p>}
            <section className="space-y-3">
              <h2 className="font-medium">Assignments</h2>
              <p className="text-sm text-muted-foreground">Each row must match all selected fields. Customer takes precedence over group, location, then channel. Higher priority breaks ties.</p>
              {draft.assignments.map((row, index) => (
                <div key={index} className="grid items-end gap-3 rounded-md border p-3 md:grid-cols-5">
                  <OptionSelect label="Customer" options={options.data?.customer} value={row.customerId} onChange={(customerId) => editAssignment(index, { customerId, groupId: customerId == null ? row.groupId : null })} />
                  <OptionSelect label="Customer group" options={options.data?.group} value={row.groupId} onChange={(groupId) => editAssignment(index, { groupId, customerId: groupId == null ? row.customerId : null })} />
                  <OptionSelect label="Location" options={options.data?.location} value={row.locationId} onChange={(locationId) => editAssignment(index, { locationId })} />
                  <label className="space-y-1 text-sm">Channel
                    <select className={control} value={row.channel ?? ""} onChange={(e) => editAssignment(index, { channel: (e.target.value || null) as Channel | null })}>
                      <option value="">Any</option>
                      {Object.entries(channels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                    </select>
                  </label>
                  {draft.assignments.length > 1 && <Button variant="outline" type="button" onClick={() => setDraft({ ...draft, assignments: draft.assignments.filter((_, i) => i !== index) })}>Remove</Button>}
                </div>
              ))}
              {canManage && <Button variant="outline" type="button" onClick={() => setDraft({ ...draft, assignments: [...draft.assignments, blankAssignment] })}>Add assignment</Button>}
            </section>
            <section className="space-y-3">
              <h2 className="font-medium">Price rules</h2>
              <p className="text-sm text-muted-foreground">Prices and quantity ranges use base units. The winning tier applies to all units of that variant. Existing discount eligibility applies after this price is set.</p>
              {draft.rules.map((row, index) => {
                const scope = (Object.keys(ruleScopes) as RuleScope[]).find((key) => row[key] != null) ?? scopeChoices[index];
                return (
                  <div key={index} className="grid items-end gap-3 rounded-md border p-3 sm:grid-cols-2 lg:grid-cols-4">
                    <label className="space-y-1 text-sm">Scope
                      <select className={control} value={scope ?? ""} onChange={(e) => {
                        const choice = e.target.value as RuleScope | "";
                        setScopeChoices((previous) => {
                          const next = { ...previous };
                          if (choice) next[index] = choice; else delete next[index];
                          return next;
                        });
                        editRule(index, { variantId: null, productId: null, categoryId: null, brandId: null });
                      }}>
                        <option value="">All products</option>
                        {Object.entries(ruleScopes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                      </select>
                    </label>
                    {scope && <OptionSelect label="Product match" empty="Choose a match" options={options.data?.[ruleScopes[scope]]} value={row[scope]} onChange={(value) => editRule(index, { [scope]: value })} />}
                    <label className="space-y-1 text-sm">Minimum quantity
                      <Input type="number" min={0} step="0.001" value={row.minQuantity} onChange={(e) => editRule(index, { minQuantity: Number(e.target.value) })} />
                    </label>
                    <label className="space-y-1 text-sm">Maximum quantity
                      <Input type="number" min={row.minQuantity} step="0.001" placeholder="No maximum" value={row.maxQuantity ?? ""} onChange={(e) => editRule(index, { maxQuantity: e.target.value ? Number(e.target.value) : null })} />
                    </label>
                    <label className="space-y-1 text-sm">Method
                      <select className={control} value={row.method} onChange={(e) => editRule(index, { method: e.target.value as Rule["method"] })}>
                        {Object.entries(methods).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                      </select>
                    </label>
                    <label className="space-y-1 text-sm">{row.method === "fixed" || row.method === "amount" ? "Amount (৳)" : "Percent (%)"}
                      <Input type="number" step={row.method === "fixed" || row.method === "amount" ? "0.01" : "0.001"} required value={row.value} onChange={(e) => editRule(index, { value: Number(e.target.value) })} />
                    </label>
                    {draft.rules.length > 1 && <Button variant="outline" type="button" onClick={() => {
                      setScopeChoices({});
                      setDraft({ ...draft, rules: draft.rules.filter((_, i) => i !== index) });
                    }}>Remove</Button>}
                  </div>
                );
              })}
              {canManage && <Button variant="outline" type="button" onClick={() => setDraft({ ...draft, rules: [...draft.rules, blankRule] })}>Add price rule</Button>}
            </section>
          </fieldset>
          {save.isError && <p role="alert" className="text-sm text-destructive">{extractApiError(save.error, "Could not save this price list.")}</p>}
          <div className="flex gap-2">
            <Button type="button" variant="outline" disabled={save.isPending} onClick={() => setDraft(null)}>{canManage ? "Cancel" : "Back"}</Button>
            {canManage && <Button type="submit" disabled={save.isPending || draft.rules.some((r, i) => {
              const scope = scopeChoices[i];
              return scope != null && r[scope] == null;
            })}>{save.isPending ? "Saving…" : "Save price list"}</Button>}
          </div>
        </form>
      )}
    </PageContainer>
  );
}
