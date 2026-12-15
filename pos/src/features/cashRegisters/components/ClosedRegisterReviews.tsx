import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getActiveBusinessId, getActiveLocationId } from "@/api/axios";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/format";
import { getClosedRegisterReviewsApi } from "../registers.api";
import { RegisterCountReviewDialog } from "./RegisterCountReviewDialog";

export function ClosedRegisterReviews() {
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<number | null>(null);
  const closed = useQuery({
    queryKey: ["register", "closed-count-reviews", getActiveBusinessId(), getActiveLocationId()],
    queryFn: getClosedRegisterReviewsApi,
    enabled: open,
  });
  return (
    <details className="rounded-lg border p-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">Closed register counts</summary>
      {open && (closed.isError ? <p role="alert">Unable to load closed registers.</p>
        : closed.isPending ? <p role="status">Loading registers…</p>
        : closed.data.length === 0 ? <p>No closed registers at this location.</p>
        : (
          <ul className="mt-2 divide-y">
            {closed.data.map((shift) => (
              <li key={shift.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div>
                  <p>{shift.registerName}</p>
                  <p className="text-xs text-muted-foreground">Opened by {shift.userName}{shift.closedAt && ` · ${formatDateTime(shift.closedAt)}`}</p>
                </div>
                <Button type="button" size="sm" variant="outline" onClick={() => setReview(shift.id)}>Review counts</Button>
              </li>
            ))}
          </ul>
        ))}
      {review !== null && <RegisterCountReviewDialog key={review} sessionId={review} onClose={() => setReview(null)} />}
    </details>
  );
}
