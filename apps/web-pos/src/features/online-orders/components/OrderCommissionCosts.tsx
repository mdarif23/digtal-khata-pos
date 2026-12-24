import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import api from "@/api/axios";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function OrderCommissionCosts({ orderId }: { orderId: number }) {
  const [shipment, setShipment] = useState(false);
  const [delivery, setDelivery] = useState("");
  const [packaging, setPackaging] = useState("");
  const [reference, setReference] = useState("");
  const save = useMutation({ mutationFn: () => api.put(`/commission/online-orders/${orderId}/fulfillment-costs`, {
    deliveryAmount: shipment ? null : Number(delivery), packagingAmount: Number(packaging), reference: reference.trim(),
  }) });
  return <details className="rounded-lg border bg-card p-4">
    <summary className="font-medium">Commission fulfillment costs</summary>
    <form className="mt-3 grid gap-3" onSubmit={(event) => { event.preventDefault(); save.mutate(); }}>
      <label className="flex items-center gap-2"><input type="checkbox" checked={shipment}
        onChange={(event) => { save.reset(); setShipment(event.target.checked); }} /> Use recorded shipment and return charges</label>
      {!shipment && <div className="grid gap-1"><Label htmlFor="commission-delivery-cost">Total delivery and return costs</Label>
        <Input id="commission-delivery-cost" type="number" min="0" step="0.01" required value={delivery}
          onChange={(event) => { save.reset(); setDelivery(event.target.value); }} /></div>}
      <div className="grid gap-1"><Label htmlFor="commission-packaging-cost">Packaging cost</Label>
        <Input id="commission-packaging-cost" type="number" min="0" step="0.01" required value={packaging}
          onChange={(event) => { save.reset(); setPackaging(event.target.value); }} /></div>
      <div className="grid gap-1"><Label htmlFor="commission-cost-evidence">Invoice or receipt reference</Label>
        <Input id="commission-cost-evidence" minLength={3} maxLength={160} required value={reference}
          onChange={(event) => { save.reset(); setReference(event.target.value); }} /></div>
      <div><Button type="submit" disabled={save.isPending}>Record costs and reconcile</Button></div>
      {save.isSuccess && <p role="status">Fulfillment costs recorded.</p>}
      {save.isError && <p role="alert">Fulfillment costs could not be recorded.</p>}
    </form>
  </details>;
}
