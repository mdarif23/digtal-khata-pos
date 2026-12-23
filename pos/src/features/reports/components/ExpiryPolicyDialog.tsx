import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useProductsQuery } from "@/features/products/public/catalog";
import type { ProductSelectOptions } from "@/features/products/public/catalog-types";
import { getErrorMessage } from "@/utils/getErrorMessage";

const endpoint = "/inventory/expiry-policy";
const selectClass = "w-full rounded-md border bg-background p-2 text-sm";
type PolicyScope = "business" | "category" | "product";
type Policy = { requireExpiry: boolean | null; minReceiveDays: number | null; minSaleDays: number | null; requireExactBatch?: boolean | null };
const dayFields = [
  ["minReceiveDays", "Minimum days at receiving"],
  ["minSaleDays", "Minimum days at sale"],
] as const;

function ProductPicker({ onSelect }: { onSelect: (id: string) => void }) {
  const catalog = useProductsQuery();
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState("");
  const term = search.trim().toLowerCase();
  const products = (catalog.data ?? []).filter((product) =>
    product.trackingType === "batch" && product.name.toLowerCase().includes(term),
  ).slice(0, 25);

  return (
    <div className="space-y-2">
      <Label htmlFor="expiry-product-search">Find a batch-tracked product</Label>
      <Input id="expiry-product-search" value={search} onChange={(event) => {
        setSearch(event.target.value);
        setSelected("");
        onSelect("");
      }} />
      {catalog.isError && <p role="alert">Unable to load products.</p>}
      <select aria-label="Product" className={selectClass} value={selected}
        disabled={catalog.isPending} onChange={(event) => {
          setSelected(event.target.value);
          onSelect(event.target.value);
        }}>
        <option value="">{catalog.isPending ? "Loading products…" : "Choose a product"}</option>
        {products.map((product) => <option key={product.id} value={product.id}>{product.name}</option>)}
      </select>
    </div>
  );
}

function PolicyEditor() {
  const businessId = useSessionStore((state) => state.businessId);
  const [scope, setScope] = useState<PolicyScope>("business");
  const [scopeId, setScopeId] = useState("");
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string } | null>(null);
  const client = useQueryClient();
  const params = scope === "business" ? {} : { [scope === "product" ? "productId" : "categoryId"]: scopeId };
  const hasScope = scope === "business" || Boolean(scopeId);
  const queryKey = ["batch-expiry-policy", businessId, scope, scopeId] as const;
  const policy = useQuery({
    queryKey,
    enabled: hasScope,
    queryFn: async ({ signal }) => (await api.get<{ data: Policy | null }>(endpoint, { params, signal })).data.data,
  });
  const categories = useQuery({
    queryKey: ["batch-expiry-policy-categories", businessId],
    enabled: scope === "category",
    queryFn: async ({ signal }) => (await api.get<ProductSelectOptions>("/product/select-options", { signal })).data.categories,
  });

  function selectScope(id: string) {
    setScopeId(id);
    setFeedback(null);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const requireExpiry = data.get("requireExpiry");
    const exact = data.get("requireExactBatch");
    const readDays = (name: string) => {
      const value = data.get(name);
      return value === "" || value === null ? null : Number(value);
    };
    setSaving(true);
    setFeedback(null);
    try {
      const result = await api.put<{ data: Policy }>(endpoint, {
        requireExpiry: requireExpiry === "inherit" ? null : requireExpiry === "yes",
        requireExactBatch: exact === "inherit" ? null : exact === "yes",
        minReceiveDays: readDays("minReceiveDays"),
        minSaleDays: readDays("minSaleDays"),
      }, { params });
      void client.invalidateQueries({ queryKey: ["batch-report"] });
      client.setQueryData(queryKey, result.data.data);
      setFeedback({ error: false, text: "Expiry policy saved." });
    } catch (error) {
      setFeedback({ error: true, text: getErrorMessage(error) });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      <fieldset disabled={saving} className="space-y-2">
        <Label htmlFor="expiry-scope">Policy scope</Label>
        <select id="expiry-scope" className={selectClass} value={scope} onChange={(event) => {
          setScope(event.target.value as PolicyScope);
          selectScope("");
        }}>
          <option value="business">Business defaults</option>
          <option value="category">Category override</option>
          <option value="product">Product override</option>
        </select>
        {scope === "category" && <select aria-label="Category" value={scopeId} className={selectClass}
          disabled={categories.isPending || categories.isError} onChange={(event) => selectScope(event.target.value)}>
          <option value="">{categories.isPending ? "Loading categories…" : "Choose a category"}</option>
          {categories.data?.map((category) => <option key={category.value} value={category.value}>{category.label}</option>)}
        </select>}
        {scope === "category" && categories.isError && <p role="alert">Unable to load categories.</p>}
        {scope === "product" && <ProductPicker onSelect={selectScope} />}
      </fieldset>
      {hasScope && policy.isPending && <p role="status">Loading expiry policy…</p>}
      {hasScope && policy.isError && <p role="alert">{getErrorMessage(policy.error)}</p>}
      {hasScope && policy.isSuccess && <form key={`${scope}:${scopeId}:${policy.dataUpdatedAt}`}
        onSubmit={(event) => void save(event)}>
        <fieldset disabled={saving} className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="expiry-required">Require an expiry date</Label>
            <select id="expiry-required" name="requireExpiry" className={selectClass}
              defaultValue={policy.data?.requireExpiry == null ? "inherit" : policy.data.requireExpiry ? "yes" : "no"}>
              <option value="inherit">Inherit</option>
              <option value="yes">Required</option>
              <option value="no">Optional</option>
            </select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="expiry-exact-batch">Require an ezPos batch label scan at live checkout</Label>
            <select id="expiry-exact-batch" name="requireExactBatch" className={selectClass}
              defaultValue={policy.data?.requireExactBatch == null ? "inherit" : policy.data.requireExactBatch ? "yes" : "no"}>
              <option value="inherit">Inherit</option>
              <option value="yes">Required</option>
              <option value="no">Optional</option>
            </select>
          </div>
          {dayFields.map(([name, label]) => <div key={name} className="grid gap-1.5">
            <Label htmlFor={name}>{label}</Label>
            <Input id={name} name={name} type="number" min={0} max={3650} step={1}
              defaultValue={policy.data?.[name] ?? ""} aria-describedby="expiry-policy-days" />
          </div>)}
          <p id="expiry-policy-days" className="text-sm text-muted-foreground">
            Leave a field blank to inherit it. Enter 0 to allow stock through its expiry day.
          </p>
          <Button type="submit" className="justify-self-start">{saving ? "Saving…" : "Save policy"}</Button>
        </fieldset>
      </form>}
      {feedback && <p role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
    </div>
  );
}

export function ExpiryPolicyDialog() {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button type="button" variant="outline">Expiry policies</Button>} />
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Expiry policies</DialogTitle>
          <DialogDescription>Set shelf-life requirements for batch-tracked products. Product rules override category and business defaults.</DialogDescription>
        </DialogHeader>
        {open && <PolicyEditor />}
      </DialogContent>
    </Dialog>
  );
}
