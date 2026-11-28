import { useEffect, useState } from "react";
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
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { useDemandSettings, useUpdateDemandSettings } from "../hooks/useDemand.js";
import type { DemandSettings } from "../types/demand.types.js";

/**
 * Per-business demand thresholds (owner/admin). Levels are COMPUTED from
 * these at read time — changing them instantly re-buckets every demand.
 * Defaults: 2 potential / 3 high / 5 very high; stale-review reminders
 * after 7 days (0 = off).
 */
export function DemandSettingsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const settingsQuery = useDemandSettings();
  const update = useUpdateDemandSettings();
  const [form, setForm] = useState<Omit<DemandSettings, "businessId">>({
    potentialThreshold: 2,
    highThreshold: 3,
    veryHighThreshold: 5,
    ownerNotificationsEnabled: true,
    staleReviewDays: 7,
  });
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (open && settingsQuery.data) {
      const { businessId: _businessId, ...rest } = settingsQuery.data;
      setForm(rest);
      setValidationError(null);
    }
  }, [open, settingsQuery.data]);

  const setNumber = (key: keyof Pick<DemandSettings, "potentialThreshold" | "highThreshold" | "veryHighThreshold" | "staleReviewDays">, value: string) => {
    const parsed = Number(value);
    setForm((prev) => ({ ...prev, [key]: Number.isFinite(parsed) ? parsed : prev[key] }));
  };

  const submit = async () => {
    if (
      form.potentialThreshold < 1 ||
      form.potentialThreshold >= form.highThreshold ||
      form.highThreshold >= form.veryHighThreshold
    ) {
      setValidationError("Thresholds must ascend: potential < high < very high.");
      return;
    }
    setValidationError(null);
    try {
      await update.mutateAsync(form);
      toast.add({
        type: "success",
        title: "Demand settings saved",
        description: "Demand levels re-bucket instantly from the new thresholds.",
      });
      onOpenChange(false);
    } catch (error) {
      toast.add({
        type: "error",
        title: "Could not save settings",
        description: getErrorMessage(error),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-hotkey-ignore className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Demand tracker settings</DialogTitle>
          <DialogDescription>
            How many customer requests earn which demand level, and when the
            owner gets reminded about untouched demands.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="grid grid-cols-3 gap-2">
            <div className="space-y-1.5">
              <Label htmlFor="demand-potential">Potential ≥</Label>
              <Input
                id="demand-potential"
                type="number"
                min={1}
                value={form.potentialThreshold}
                onChange={(event) => setNumber("potentialThreshold", event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="demand-high">High ≥</Label>
              <Input
                id="demand-high"
                type="number"
                min={1}
                value={form.highThreshold}
                onChange={(event) => setNumber("highThreshold", event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="demand-very-high">Very high ≥</Label>
              <Input
                id="demand-very-high"
                type="number"
                min={1}
                value={form.veryHighThreshold}
                onChange={(event) => setNumber("veryHighThreshold", event.target.value)}
              />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Requests counted per demand: 1 → New, then Potential / High / Very
            high as the counts cross these thresholds.
          </p>

          <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
            <div>
              <p className="text-sm font-medium">Owner notifications</p>
              <p className="text-xs text-muted-foreground">
                Alert when a demand crosses High / Very high.
              </p>
            </div>
            <Switch
              checked={form.ownerNotificationsEnabled}
              onCheckedChange={(checked) =>
                setForm((prev) => ({ ...prev, ownerNotificationsEnabled: checked }))
              }
              aria-label="Toggle owner demand notifications"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="demand-stale">Stale review reminder (days)</Label>
            <Input
              id="demand-stale"
              type="number"
              min={0}
              max={365}
              value={form.staleReviewDays}
              onChange={(event) => setNumber("staleReviewDays", event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              Remind once per day about demands waiting this long without a
              decision. 0 turns reminders off.
            </p>
          </div>

          {validationError ? (
            <p className="text-sm text-destructive" role="alert">
              {validationError}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={update.isPending}>
            {update.isPending ? "Saving…" : "Save settings"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
