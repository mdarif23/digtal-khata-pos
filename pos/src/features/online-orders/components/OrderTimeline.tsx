import { formatDateTime } from "@/lib/format";
import type { OrderTimelineEvent } from "../types/onlineOrders.types";

const EVENT_LABELS: Record<string, string> = {
  created: "Order received",
  counter_delivery_created: "Delivery recorded at checkout",
  confirmed: "Order confirmed",
  processing: "Processing started",
  package_added: "Package recorded",
  package_updated: "Package updated",
  package_removed: "Package removed",
  ready_to_ship: "Marked ready to ship",
  courier_assigned: "Courier assigned",
  courier_booked: "Courier shipment booked",
  courier_booking_review: "Courier booking needs confirmation",
  courier_booking_rejected: "Courier booking rejected",
  courier_booking_recovered: "Courier booking confirmed by invoice",
  courier_status_updated: "Courier tracking updated",
  courier_tracking_updated: "Courier tracking message",
  courier_return_updated: "Courier return updated",
  shipped: "Order shipped",
  delivered: "Order delivered",
  ready_for_pickup: "Order ready for pickup",
  picked_up: "Pickup confirmed",
  payment_recorded: "Payment collected",
  courier_cod_reconciled: "Courier COD reconciled",
  courier_fee_reconciled: "Courier fee reconciled",
  courier_return_fee_reconciled: "Courier return fee reconciled",
  courier_unexpected_cod_held: "Unexpected COD held for refund",
  courier_unexpected_cod_refunded: "Unexpected COD refunded to customer",
  courier_unexpected_cod_refund_reversed: "Customer COD refund reversed",
  courier_remittance_reversed: "Courier remittance reversed",
  cancelled: "Order cancelled",
  partially_returned: "Partially returned",
  returned: "Returned",
  assigned: "Order assigned",
  reassigned: "Order reassigned",
  unassigned: "Assignment removed",
  delivery_failed: "Delivery failed",
};

function actorName(event: OrderTimelineEvent): string {
  if (event.actorType === "integration" && event.actorLabel) return event.actorLabel;
  if (event.actorUserId) return "Staff";
  if (event.actorLabel) return event.actorLabel;
  return event.actorType === "system" ? "System" : "Staff";
}

interface OrderTimelineProps {
  events: OrderTimelineEvent[] | undefined;
  isLoading: boolean;
}

/** Chronological audit history for one order — append-only on the backend. */
export function OrderTimeline({ events, isLoading }: OrderTimelineProps) {
  if (isLoading) {
    return (
      <div className="space-y-3">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-10 animate-pulse rounded-md bg-muted" />
        ))}
      </div>
    );
  }
  if (!events || events.length === 0) {
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">
        No activity recorded yet.
      </p>
    );
  }
  return (
    <ol className="relative space-y-5 border-l border-border pl-5">
      {events.map((event) => (
        <li key={event.id} className="relative">
          <span
            className="absolute -left-[26px] top-1.5 h-3 w-3 rounded-full border-2 border-card bg-info"
            aria-hidden="true"
          />
          <p className="text-sm font-medium text-foreground">
            {EVENT_LABELS[event.eventType] ?? event.eventType.replace(/_/g, " ")}
          </p>
          <p className="text-xs text-muted-foreground">
            {formatDateTime(event.createdAt)} · {actorName(event)}
          </p>
          {event.note ? (
            <p className="mt-0.5 text-xs text-muted-foreground">{event.note}</p>
          ) : null}
          {(event.eventType === "courier_status_updated" || event.eventType === "courier_return_updated") && event.newStatus && (
            <p className="mt-0.5 text-xs capitalize text-muted-foreground">{event.newStatus.replaceAll("_", " ")}</p>
          )}
        </li>
      ))}
    </ol>
  );
}
