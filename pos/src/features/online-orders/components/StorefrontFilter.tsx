import { useQuery } from "@tanstack/react-query";
import api from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";

export type StoreSelection = number | "unattributed" | "";

export function StorefrontFilter({ value, onChange }: {
  value: StoreSelection;
  onChange: (value: StoreSelection) => void;
}) {
  const businessId = useSessionStore(s => s.businessId);
  const stores = useQuery({
    queryKey: ["order-storefront-options", businessId],
    enabled: !!businessId,
    retry: false,
    queryFn: async () => {
      const response = await api.get<{data: {id:number; name:string}[]}>(
        `/businesses/${businessId}/storefronts`,
      );
      return response.data.data;
    },
  });
  return (
    <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
      Storefront
      <select className="rounded-md border border-input bg-background px-2 py-1.5 text-sm"
        value={value} onChange={e => {
          const id = e.target.value;
          onChange(id === "" || id === "unattributed" ? id : Number(id));
        }}>
        <option value="">All stores</option>
        <option value="unattributed">Unattributed storefront orders</option>
        {stores.data?.map(store => (
          <option key={store.id} value={store.id}>{store.name} · #{store.id}</option>
        ))}
      </select>
      {stores.isError && <span>Store names unavailable</span>}
    </label>
  );
}
