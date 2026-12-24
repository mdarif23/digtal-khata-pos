import { useCallback, useEffect, useState } from "react";
import { toast } from "@/components/ui/toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { hasPermission } from "@/auth/sessionStore";
import {
  getAchievementsApi,
  setTargetApi,
  displayTargetAmount,
  targetMetricLabels,
  type TargetAchievement,
  type TargetMetric,
} from "./commission.api";

function extractError(error: unknown, fallback: string): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "response" in error &&
    typeof (error as { response?: { data?: { message?: string } } }).response
      ?.data?.message === "string"
  ) {
    return (error as { response: { data: { message: string } } }).response.data
      .message;
  }
  return fallback;
}

interface UserOption {
  userId: number;
  fullName: string;
  isActive: boolean;
}

/**
 * Sales targets (Phase 5 — Feature 13): per-user period targets with
 * achievement computed from salesperson-attributed completed sales.
 */
export function TargetsPage() {
  const [achievements, setAchievements] = useState<TargetAchievement[] | null>(null);
  const [users, setUsers] = useState<UserOption[]>([]);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    userId: "",
    periodType: "monthly",
    periodStart: "",
    periodEnd: "",
    targetAmount: "",
    metric: "revenue" as TargetMetric,
    locationId: "",
    memberIds: "",
    branchWide: false,
    productId: "", categoryId: "", brandId: "",
  });

  const load = useCallback(async () => {
    try {
      const [a, u] = await Promise.all([
        getAchievementsApi(),
        import("@/api/axios.js").then((axios) =>
          axios.default
            .get<{ success: boolean; data: UserOption[] }>("/users")
            .then((res) => (res.data.data ?? []).filter((x) => x.isActive))
            .catch(() => [] as UserOption[]),
        ),
      ]);
      setAchievements(a);
      setUsers(u);
    } catch (error) {
      toast.add({ title: extractError(error, "Unable to load targets."), type: "error" });
      setAchievements([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    if (form.userId === "" || !form.periodStart || !form.periodEnd || form.targetAmount === "") {
      toast.add({ title: "Fill the user, period and target amount.", type: "error" });
      return;
    }
    setSaving(true);
    try {
      await setTargetApi({
        userId: Number(form.userId),
        periodType: form.periodType,
        periodStart: form.periodStart,
        periodEnd: form.periodEnd,
        targetAmount: Number(form.targetAmount),
        metric: form.metric,
        scope: {
          ...(form.locationId ? { locationId: Number(form.locationId) } : {}),
          ...(form.branchWide ? { branchWide: true } : {}),
          ...(form.memberIds ? { memberUserIds: form.memberIds.split(",").map((value) => Number(value.trim())) } : {}),
          ...(form.productId ? { productId: Number(form.productId) } : {}),
          ...(form.categoryId ? { categoryId: Number(form.categoryId) } : {}),
          ...(form.brandId ? { brandId: Number(form.brandId) } : {}),
        },
      });
      toast.add({ title: "Target saved.", type: "success" });
      setAchievements(await getAchievementsApi());
    } catch (error) {
      toast.add({ title: extractError(error, "Unable to save the target."), type: "error" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="grid gap-5 p-4 lg:p-6">
      <div>
        <h1 className="text-xl font-semibold">Sales targets</h1>
        <p className="text-sm text-muted-foreground">
          Employee, team, and branch targets with measured progress.
        </p>
      </div>

      <section className="grid gap-3 rounded-md border p-4">
        <h2 className="font-medium">Set a target</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 lg:items-end">
          <div className="grid gap-1.5">
            <Label htmlFor="target-user">Assigned employee</Label>
            <select
              id="target-user"
              className="rounded-md border bg-background p-2 text-sm"
              value={form.userId}
              onChange={(e) => setForm({ ...form, userId: e.target.value })}
            >
              <option key="pick-user" value="">Pick a user</option>
              {users.map((user) => (
                <option key={user.userId} value={user.userId}>
                  {user.fullName}
                </option>
              ))}
            </select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="target-type">Period</Label>
            <select
              id="target-type"
              className="rounded-md border bg-background p-2 text-sm"
              value={form.periodType}
              onChange={(e) => setForm({ ...form, periodType: e.target.value })}
            >
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
              <option value="quarterly">Quarterly</option>
              <option value="yearly">Yearly</option>
              <option value="custom">Custom</option>
            </select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="target-start">Start</Label>
            <Input
              id="target-start"
              type="date"
              value={form.periodStart}
              onChange={(e) => setForm({ ...form, periodStart: e.target.value })}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="target-end">End</Label>
            <Input
              id="target-end"
              type="date"
              value={form.periodEnd}
              onChange={(e) => setForm({ ...form, periodEnd: e.target.value })}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="target-amount">Target</Label>
            <Input
              id="target-amount"
              type="number"
              min={0}
              value={form.targetAmount}
              onChange={(e) => setForm({ ...form, targetAmount: e.target.value })}
            />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
          <div className="grid gap-1"><Label htmlFor="target-metric">Metric</Label>
            <select id="target-metric" className="rounded border bg-background p-2" value={form.metric}
              onChange={(event) => setForm({ ...form, metric: event.target.value as TargetMetric })}>
              {(Object.keys(targetMetricLabels) as TargetMetric[]).filter((metric) => metric !== "gross_profit" || hasPermission("reports.profit.view"))
                .map((metric) => <option key={metric} value={metric}>{targetMetricLabels[metric]}</option>)}
            </select></div>
          <div><Label htmlFor="target-location">Location ID</Label><Input id="target-location" type="number" min="1" value={form.locationId}
            onChange={(event) => setForm({ ...form, locationId: event.target.value })} /></div>
          <div><Label htmlFor="target-team">Team user IDs</Label><Input id="target-team" value={form.memberIds} placeholder="3, 7, 12" disabled={form.branchWide}
            onChange={(event) => setForm({ ...form, memberIds: event.target.value })} /></div>
          {(["productId", "categoryId", "brandId"] as const).map((field) => <div key={field}>
            <Label htmlFor={`target-${field}`}>{{ productId: "Product ID", categoryId: "Category ID", brandId: "Brand ID" }[field]}</Label>
            <Input id={`target-${field}`} type="number" min="1" value={form[field]} onChange={(event) => setForm({ ...form, [field]: event.target.value })} />
          </div>)}
          <label className="flex items-center gap-2"><input type="checkbox" checked={form.branchWide}
            onChange={(event) => setForm({ ...form, branchWide: event.target.checked, memberIds: "" })} /> Count all attributed sales at this location</label>
        </div>
        <div>
          <Button size="sm" onClick={() => void save()} disabled={saving}>
            {saving ? "Saving…" : "Save target"}
          </Button>
        </div>
      </section>

      <section className="grid gap-2">
        <h2 className="font-medium">Achievement</h2>
        {achievements === null ? (
          <Skeleton className="h-32 w-full" />
        ) : achievements.length === 0 ? (
          <p className="text-sm text-muted-foreground">No targets set.</p>
        ) : (
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left">
                <tr>
                  <th className="p-2 font-medium">User</th>
                  <th className="p-2 font-medium">Period</th>
                  <th className="p-2 text-right font-medium">Target</th>
                  <th className="p-2 text-right font-medium">Actual</th>
                  <th className="p-2 font-medium">Progress</th>
                </tr>
              </thead>
              <tbody>
                {achievements.map((row) => (
                  <tr key={row.id} className="border-t">
                    <td className="p-2 font-medium">{row.userName}<span className="block text-xs">{targetMetricLabels[row.metric]}</span></td>
                    <td className="p-2 text-xs text-muted-foreground">
                      {row.periodType} · {row.periodStart} → {row.periodEnd}
                    </td>
                    <td className="p-2 text-right font-mono">
                      {displayTargetAmount(row.metric, row.targetAmount)}
                    </td>
                    <td className="p-2 text-right font-mono">
                      {displayTargetAmount(row.metric, row.actualAmount)}
                    </td>
                    <td className="p-2">
                      {row.achievementPercent === null ? (
                        "—"
                      ) : (
                        <span
                          className={
                            row.achievementPercent >= 100
                              ? "font-semibold text-success"
                              : "font-semibold text-warning"
                          }
                        >
                          {row.achievementPercent}%
                        </span>
                      )}
                      {row.remainingAmount !== null && <p>{displayTargetAmount(row.metric, row.remainingAmount)} remaining · {row.remainingDays} days</p>}
                      {row.remainingDays > 0 && <p className="text-xs text-muted-foreground">Expected {displayTargetAmount(row.metric, row.expectedProgress)} by today
                        {row.requiredPerDay !== null && ` · ${displayTargetAmount(row.metric, row.requiredPerDay)} per day required`}
                        {row.projectedAmount !== null && ` · ${displayTargetAmount(row.metric, row.projectedAmount)} estimated at period end`}</p>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
