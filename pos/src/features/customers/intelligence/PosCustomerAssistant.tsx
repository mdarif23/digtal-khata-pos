import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useCustomerStore } from "@/store/useCustomerStore";
import { useBundleQuickAdd } from "@/features/pos/hooks/useBundleQuickAdd";
import type { PosBundle } from "@/features/pos/bundleCart";
import { usePermissions } from "@/hooks/usePermissions";
import { useIntelligence, intelligenceError, type BuyAgain } from "./customerIntelligence.api";

export function PosCustomerAssistant({ online, add }: { online: boolean; add: (variantId: number) => void }) {
  const customerId = useCustomerStore((state) => state.showCustomerInfo?.id ?? 0);
  const { hasPermission } = usePermissions();
  const [openedFor, setOpenedFor] = useState(0);
  const permitted = online && customerId > 0 && hasPermission("customers.view") && hasPermission("pos.view");
  const open = permitted && customerId === openedFor;
  const data = useIntelligence<BuyAgain[]>(`/pos/${customerId}`, undefined, open);
  const bundles = useIntelligence<(PosBundle & { matches: string[] })[]>(`/pos/${customerId}/bundles`, undefined, open && !!data.data?.length);
  const quickAdd = useBundleQuickAdd();
  if (!permitted) return null;

  return <div className="mt-2 space-y-2">
    <Button type="button" size="sm" variant="outline" aria-expanded={open} onClick={() => setOpenedFor(open ? 0 : customerId)}>Buy again</Button>
    {open && <div className="space-y-1 rounded-md border bg-background p-2 text-sm">
      {data.isPending && <p role="status">Loading suggestions…</p>}
      {data.error && <p role="status">{intelligenceError(data.error)}</p>}
      {data.data?.length === 0 && <p>No eligible products at this location.</p>}
      {data.data?.map((item) => <div className="flex items-center justify-between gap-2" key={item.variantId}>
        <span>{item.name} {item.sku && `· ${item.sku}`} <small className="text-muted-foreground">· Bought {item.purchases}×</small></span>
        <Button type="button" size="sm" variant="outline" onClick={() => add(item.variantId)}>Add</Button>
      </div>)}
      {bundles.data?.map((bundle) => <div className="flex items-center justify-between gap-2 border-t pt-1" key={bundle.id}>
        <span>{bundle.name}<small className="block text-muted-foreground">Includes {bundle.matches.join(", ")} from recent purchases</small></span>
        <Button type="button" size="sm" variant="outline" onClick={() => void quickAdd(bundle)}>Add bundle</Button>
      </div>)}
    </div>}
  </div>;
}
