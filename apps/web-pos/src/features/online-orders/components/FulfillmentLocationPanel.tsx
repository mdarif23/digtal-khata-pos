import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { getOrderFulfillmentLocations, moveOrderFulfillmentLocation } from "../api/onlineOrders.api";
import { useOrderMutation } from "../hooks/useOnlineOrders";

export function FulfillmentLocationPanel({ orderId }: { orderId: number }) {
  const [open, setOpen] = useState(false);
  const [destination, setDestination] = useState("");
  const query = useQuery({ queryKey: ["fulfillment-location-options", orderId], queryFn: () => getOrderFulfillmentLocations(orderId),
    enabled: open, retry: false, staleTime: 0 });
  const mutation = useOrderMutation((input: { locationId: number; expectedSourceId: number }) =>
    moveOrderFulfillmentLocation(orderId, input.locationId, input.expectedSourceId));

  return <section className="grid gap-2 rounded-md border p-3 text-sm">
    <Button variant="outline" className="justify-self-start" onClick={() => { setOpen(!open); setDestination(""); }}>
      {open ? "Hide alternative locations" : "Check alternative fulfillment locations"}
    </Button>
    {open && query.isLoading && <p role="status">Checking the order’s complete stock requirement…</p>}
    {open && query.isError && <p role="alert">{getErrorMessage(query.error)}</p>}
    {open && query.data && (query.data.locations.length ? <>
      <label className="grid gap-1">Fulfillment location
        <select className="rounded-md border bg-background p-2" value={destination} onChange={(event) => setDestination(event.target.value)}>
          <option value="">Choose a location</option>
          {query.data.locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
        </select>
      </label>
      <Button disabled={!destination || mutation.isPending} onClick={() => {
        if (!query.data) return;
        mutation.mutate({ locationId: Number(destination), expectedSourceId: query.data.currentLocationId }, {
          onSuccess: () => {
            toast.add({ title: "Order reservations moved", type: "success" });
            setOpen(false);
            setDestination("");
            void query.refetch();
          },
        });
      }}>Move order reservations</Button>
      {mutation.isError && <p role="alert">{getErrorMessage(mutation.error)}</p>}
    </> : <p>No assigned location can reserve the complete order.</p>)}
  </section>;
}
