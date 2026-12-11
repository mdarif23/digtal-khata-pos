import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { useDebouncedValue, useDemandsQuery, useMergeDemands } from "../hooks/useDemand.js";
import { DemandLevelBadge } from "./DemandBadges.js";
import type { DemandListRow } from "../types/demand.types.js";

/**
 * Merge a duplicate demand into a surviving one. Requests MOVE to the
 * target (never deleted); the source stays in history with a merged
 * marker and disappears from all lists. Side-by-side comparison keeps
 * the accidental-merge risk low; the backend re-verifies everything.
 */
export function DemandMergeDialog({
  source,
  open,
  onOpenChange,
}: {
  source: DemandListRow | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [search, setSearch] = useState("");
  const [targetId, setTargetId] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const debouncedSearch = useDebouncedValue(search.trim());
  const merge = useMergeDemands();

  const candidatesQuery = useDemandsQuery({
    ...(debouncedSearch && { search: debouncedSearch }),
    pageSize: 10,
  });
  const candidates = (candidatesQuery.data?.data ?? []).filter(
    (row) => row.id !== source?.id,
  );

  const reset = () => {
    setSearch("");
    setTargetId(null);
    setReason("");
  };

  const submit = async () => {
    if (!source || targetId === null) return;
    try {
      await merge.mutateAsync({
        id: source.id,
        targetDemandId: targetId,
        ...(reason.trim() && { reason: reason.trim() }),
      });
      toast.add({
        type: "success",
        title: "Demands merged",
        description: `All requests from "${source.name}" moved to the surviving demand.`,
      });
      reset();
      onOpenChange(false);
    } catch (error) {
      toast.add({
        type: "error",
        title: "Could not merge the demands",
        description: getErrorMessage(error),
      });
    }
  };

  const target = candidates.find((row) => row.id === targetId) ?? null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogContent data-hotkey-ignore className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Merge duplicate demand</DialogTitle>
          <DialogDescription>
            Keep ONE demand for the same product. The surviving demand
            collects every request; nothing is deleted.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="rounded-lg border border-border bg-muted/30 px-3 py-2">
            <p className="text-xs text-muted-foreground">This demand (source)</p>
            <p className="text-sm font-medium">{source?.name}</p>
            <p className="text-xs text-muted-foreground">
              {source?.requestCount ?? 0} requests · {source?.uniqueCustomerCount ?? 0} unique customers
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="merge-target-search">Surviving demand</Label>
            <Input
              id="merge-target-search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search by product name…"
              autoComplete="off"
            />
            <div className="max-h-44 overflow-y-auto rounded-lg border">
              {candidatesQuery.isPending ? (
                <p className="px-3 py-3 text-xs text-muted-foreground">Loading…</p>
              ) : candidates.length === 0 ? (
                <p className="px-3 py-3 text-xs text-muted-foreground">
                  No other demands match.
                </p>
              ) : (
                candidates.map((row) => (
                  <button
                    key={row.id}
                    type="button"
                    className={`flex w-full items-center justify-between gap-2 border-b px-3 py-2 text-left text-sm last:border-b-0 ${
                      targetId === row.id ? "bg-muted" : "hover:bg-muted/50"
                    }`}
                    onClick={() => setTargetId(row.id)}
                  >
                    <span className="truncate">{row.name}</span>
                    <span className="flex shrink-0 items-center gap-2">
                      <DemandLevelBadge level={row.level} />
                      <span className="text-xs text-muted-foreground">
                        {row.requestCount} req
                      </span>
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="merge-reason">Reason (optional)</Label>
            <Input
              id="merge-reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="e.g. same product, different spelling"
            />
          </div>

          {target ? (
            <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
              “{source?.name}” ({source?.requestCount} requests) merges into “
              {target.name}” ({target.requestCount} requests →{" "}
              {(target.requestCount ?? 0) + (source?.requestCount ?? 0)}).
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            onClick={submit}
            disabled={targetId === null || merge.isPending}
          >
            {merge.isPending ? "Merging…" : "Merge into survivor"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
