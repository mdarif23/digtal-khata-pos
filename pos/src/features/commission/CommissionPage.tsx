import { useCallback, useEffect, useState } from "react";
import { RefreshCcw } from "lucide-react";
import { PerformanceScorecard } from "./PerformanceScorecard";
import { ConfigurableScorecards } from "./ConfigurableScorecards";
import { CommissionPrograms } from "./CommissionPrograms";
import { CommissionPlans } from "./CommissionPlans";
import { CommissionPeriodReview } from "./CommissionPeriodReview";
import { CommissionRuleDefaults, useCommissionRuleDefaults } from "./CommissionRuleDefaults";
import { CommissionDisputes } from "./CommissionDisputes";
import { CommissionRisk, CommissionRiskQueue } from "./CommissionRisk";
import { CommissionLeaderboard } from "./CommissionLeaderboard";
import { CommissionRecommendations } from "./CommissionRecommendations";
import { CommissionBatchDialog } from "./CommissionBatchDialog";
import { CommissionEntryActions } from "./CommissionEntryActions";
import { hasPermission, useSessionStore } from "@/auth/sessionStore";
import { Link } from "react-router";
import { getPaymentAccountsApi } from "@/features/finance/finance.api";
import type { PaymentAccount } from "@/features/finance/finance.types";
import api from "@/api/axios.js";
import { toast } from "@/components/ui/toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  type CommissionTotals,
  createRuleApi,
  listEntriesApi,
  listRulesApi,
  transitionEntryApi,
  recordCommissionSettlement,
  updateRuleApi,
  changeRulePublication,
  type CommissionEntryRow,
  type CommissionRule,
} from "./commission.api";
import { formatCurrency } from "@/features/reports/utils/reportUtils";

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

const STATUS_FILTERS = ["all", "calculated", "pending", "approved", "payable", "paid", "reversed"] as const;
const emptyRule = {
  name: "", calcMethod: "percentage_of_sales", rate: "5", userId: "", productId: "",
  categoryId: "", variantId: "", brandId: "", customerGroupId: "", locationId: "", startsOn: "", endsOn: "",
  channel: "", minMarginPercent: "", maxAmount: "", monthlyLimit: "", memberUserIds: "",
  clearanceActionId: "", inactivityDays: "", customerOutcome: "" as "" | "first_verified_purchase" | "repeat_purchase" | "reactivation" | "qualified_referral",
  draft: false, dueCollection: false, paidAtCheckout: false, deferUntilPaid: false, earnByInstallment: false, deferUntilDelivered: false,
  includeFulfillmentCosts: false, stack: false,
};

/**
 * Commission management (Phase 5 — Feature 13): rules, entry ledger with
 * the forward-only lifecycle, and totals. Targets live on the Targets page.
 */
export function CommissionPage() {
  const owner = useSessionStore((state) => state.roleSlug === "owner");
  const [rules, setRules] = useState<CommissionRule[] | null>(null);
  const [rows, setRows] = useState<CommissionEntryRow[] | null>(null);
  const [totals, setTotals] = useState<CommissionTotals | null>(null);
  const [statusFilter, setStatusFilter] = useState<(typeof STATUS_FILTERS)[number]>("all");
  const [acting, setActing] = useState(false);
  const [users, setUsers] = useState<{ userId: number; fullName: string }[]>([]);
  const [approval, setApproval] = useState<CommissionEntryRow | null>(null);
  const [dueOn, setDueOn] = useState("");

  const load = useCallback(async () => {
    try {
      const [r, e] = await Promise.all([
        listRulesApi(),
        listEntriesApi({
          ...(statusFilter !== "all" ? { status: statusFilter } : {}),
        }),
      ]);
      setRules(r);
      setRows(e.rows);
      setTotals(e.totals);
      api
        .get<{ data: { userId: number; fullName: string; status: string }[] }>("/commission/members")
        .then((res) => setUsers((res.data.data ?? []).filter((user) => user.status === "active")))
        .catch(() => setUsers([]));
    } catch (error) {
      toast.add({ title: extractError(error, "Unable to load commissions."), type: "error" });
      setRules([]);
      setRows([]);
    }
  }, [statusFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  const [accounts, setAccounts] = useState<PaymentAccount[]>([]);
  const [settlement, setSettlement] = useState<{
    entry: CommissionEntryRow; clientKey: string; amount: string; accountId: string; reference: string;
  } | null>(null);

  async function openSettlement(entry: CommissionEntryRow) {
    try {
      setAccounts((await getPaymentAccountsApi()).filter((account) => account.isActive));
      setSettlement({ entry, clientKey: crypto.randomUUID(), amount: entry.outstanding, accountId: "", reference: "" });
    } catch (error) {
      toast.add({ title: extractError(error, "Unable to load payment accounts."), type: "error" });
    }
  }

  async function settle() {
    if (!settlement) return;
    const account = accounts.find((item) => item.id === Number(settlement.accountId));
    if (!account) return;
    setActing(true);
    try {
      await recordCommissionSettlement(settlement.entry.id, {
        clientKey: settlement.clientKey, amount: Number(settlement.amount), paymentAccountId: account.id,
        method: account.type === "cash" ? "cash" : account.type === "mfs" ? "mobile" : "bank",
        reference: settlement.reference.trim(),
      });
      setSettlement(null);
      void load();
      toast.add({ title: "Commission payment recorded.", type: "success" });
    } catch (error) {
      toast.add({ title: extractError(error, "Unable to record payment."), type: "error" });
    } finally {
      setActing(false);
    }
  }

  async function approve(entry: CommissionEntryRow) {
    setActing(true);
    try {
      await transitionEntryApi(entry.id, "approved", dueOn || undefined);
      setApproval(null);
      setDueOn("");
      toast.add({ title: "Commission approved.", type: "success" });
      void load();
    } catch (error) {
      toast.add({ title: extractError(error, "Unable to update the entry."), type: "error" });
    } finally {
      setActing(false);
    }
  }

  const [showPrograms, setShowPrograms] = useState(false);
  const [ruleFormOpen, setRuleFormOpen] = useState(false);
  const [ruleForm, setRuleForm] = useState(emptyRule);
  const ruleDefaults = useCommissionRuleDefaults();
  const [revision, setRevision] = useState<{ rule: CommissionRule; name: string; rate: string; startsOn: string } | null>(null);
  const [simulationDates, setSimulationDates] = useState({ from: "", to: "" });
  const [simulation, setSimulation] = useState<{ covered: number; missing: number; recorded: string; projected: string; difference: string } | null>(null);
  const [batchIds, setBatchIds] = useState<number[]>([]);
  const [batchMode, setBatchMode] = useState<"approval" | "settlement" | null>(null);
  const batchEntries = (rows ?? []).filter((entry) => batchIds.includes(entry.id));

  function ruleInput(): Parameters<typeof createRuleApi>[0] {
    return {
        name: ruleForm.name.trim(),
        calcMethod: ruleForm.calcMethod,
        rate: Number(ruleForm.rate) || 0,
        userId: ruleForm.userId === "" ? null : Number(ruleForm.userId),
        isActive: true,
        draft: ruleForm.draft,
        useBusinessDefaults: false,
        ...(ruleForm.productId ? { productId: Number(ruleForm.productId) } : {}),
        ...(ruleForm.categoryId ? { categoryId: Number(ruleForm.categoryId) } : {}),
        policy: {
          ...(ruleForm.startsOn ? { startsOn: ruleForm.startsOn } : {}),
          ...(ruleForm.endsOn ? { endsOn: ruleForm.endsOn } : {}),
          ...(ruleForm.variantId ? { variantId: Number(ruleForm.variantId) } : {}),
          ...(ruleForm.brandId ? { brandId: Number(ruleForm.brandId) } : {}),
          ...(ruleForm.customerGroupId ? { customerGroupId: Number(ruleForm.customerGroupId) } : {}),
          ...(ruleForm.locationId ? { locationId: Number(ruleForm.locationId) } : {}),
          ...(ruleForm.channel ? { channel: ruleForm.channel } : {}),
          ...(ruleForm.minMarginPercent ? { minMarginPercent: Number(ruleForm.minMarginPercent) } : {}),
          ...(ruleForm.maxAmount ? { maxAmount: Number(ruleForm.maxAmount) } : {}),
          ...(ruleForm.monthlyLimit ? { monthlyLimit: Number(ruleForm.monthlyLimit) } : {}),
          ...(ruleForm.clearanceActionId ? { clearanceActionId: Number(ruleForm.clearanceActionId) } : {}),
          ...(ruleForm.customerOutcome ? { customerOutcome: ruleForm.customerOutcome } : {}),
          ...(ruleForm.customerOutcome === "reactivation" && ruleForm.inactivityDays ? { inactivityDays: Number(ruleForm.inactivityDays) } : {}),
          ...(ruleForm.memberUserIds ? { memberUserIds: ruleForm.memberUserIds.split(",").map((id) => Number(id.trim())) } : {}),
          paidAtCheckout: ruleForm.paidAtCheckout, deferUntilPaid: ruleForm.deferUntilPaid,
          earnByInstallment: ruleForm.earnByInstallment,
          includeFulfillmentCosts: ruleForm.calcMethod === "percentage_of_contribution" && ruleForm.includeFulfillmentCosts,
          deferUntilDelivered: ruleForm.deferUntilDelivered, stack: ruleForm.stack,
          source: ruleForm.dueCollection ? "due_collection" : "sale",
        },
    };
  }

  async function openRuleBuilder() {
    const response = await ruleDefaults.refetch();
    if (response.isError) {
      toast.add({ title: "Unable to load commission rule defaults.", type: "error" });
      return;
    }
    const preset = response.data;
    setRuleForm(preset ? {
      ...emptyRule, calcMethod: preset.calcMethod, rate: String(preset.rate), draft: preset.draft, stack: preset.stack,
      minMarginPercent: String(preset.minMarginPercent ?? ""), maxAmount: String(preset.maxAmount ?? ""),
      monthlyLimit: String(preset.monthlyLimit ?? ""), paidAtCheckout: preset.eligibility === "paid_at_checkout",
      deferUntilPaid: preset.eligibility === "full_payment", earnByInstallment: preset.eligibility === "installments",
    } : emptyRule);
    setRuleFormOpen(true);
  }

  const [proposed, setProposed] = useState<{ covered: number; missing: number; recorded: string; projected: string; difference: string;
    grossAfterCommission: string | null; breakdown: { userId: number; locationId: number | null; difference: string }[] } | null>(null);
  async function previewEligibility() {
    setActing(true);
    setProposed(null);
    try {
      const { data } = await api.post<{ data: NonNullable<typeof proposed> }>("/commission/simulate-eligibility", { ...ruleInput(), ...simulationDates });
      setProposed(data.data);
    } catch (error) {
      toast.add({ title: extractError(error, "Unable to preview eligibility."), type: "error" });
    } finally {
      setActing(false);
    }
  }

  async function createRule() {
    setActing(true);
    try {
      await createRuleApi(ruleInput());
      setRules(await listRulesApi());
      setRuleFormOpen(false);
      setRuleForm(emptyRule);
      setProposed(null);
      toast.add({ title: "Rule created.", type: "success" });
    } catch (error) {
      toast.add({ title: extractError(error, "Unable to create the rule."), type: "error" });
    } finally {
      setActing(false);
    }
  }

  async function toggleRule(rule: CommissionRule) {
    try {
      await updateRuleApi(rule.id, { isActive: !rule.isActive });
      setRules(await listRulesApi());
    } catch (error) {
      toast.add({ title: extractError(error, "Unable to update the rule."), type: "error" });
    }
  }

  async function saveRevision() {
    if (!revision) return;
    setActing(true);
    try {
      const { rule, name, rate, startsOn } = revision;
      const policy = { ...rule.policy };
      if (startsOn) policy.startsOn = startsOn;
      else delete policy.startsOn;
      await updateRuleApi(rule.id, { name: name.trim(), rate: Number(rate), draft: true, policy });
      setRules(await listRulesApi());
      setRevision(null);
      toast.add({ title: "Draft saved.", type: "success" });
    } catch (error) {
      toast.add({ title: extractError(error, "Unable to save the draft."), type: "error" });
    } finally {
      setActing(false);
    }
  }

  async function previewRevision() {
    if (!revision) return;
    setActing(true);
    setSimulation(null);
    try {
      const response = await api.post<{ data: NonNullable<typeof simulation> }>(`/commission/rules/${revision.rule.id}/simulate`, {
        ...simulationDates, rate: Number(revision.rate),
      });
      setSimulation(response.data.data);
    } catch (error) {
      toast.add({ title: extractError(error, "Unable to simulate this rate."), type: "error" });
    } finally {
      setActing(false);
    }
  }

  async function publishRule(rule: CommissionRule, action: "submit" | "return" | "publish" | "archive") {
    try {
      await changeRulePublication(rule.id, action);
      setRules(await listRulesApi());
    } catch (error) {
      toast.add({ title: extractError(error, "Unable to change plan publication."), type: "error" });
    }
  }

  async function reviewReferrals() {
    setActing(true);
    try {
      const { data } = await api.post<{ data: { released: number; closed: number } }>("/commission/referrals/reconcile");
      toast.add({ title: `${data.data.released} referral awards ready for approval · ${data.data.closed} closed`, type: "success" });
      void load();
    } catch (error) {
      toast.add({ title: extractError(error, "Unable to review referrals."), type: "error" });
    } finally {
      setActing(false);
    }
  }

  return (
    <div className="grid gap-5 p-4 lg:p-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">Commissions</h1>
          <Link to="/my-commission" className="text-sm underline">My commission statement</Link>
          <p className="text-sm text-muted-foreground">
            Salesperson commission rules and the entry ledger.
          </p>
        </div>
        <Button variant="outline" size="sm" className="gap-1.5" onClick={() => void load()}>
          <RefreshCcw className="size-4" /> Refresh
        </Button>
      </div>

      {totals ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
          <div className="rounded-md border p-3">
            <p className="text-xs text-muted-foreground">Estimated</p>
            <p className="text-lg font-semibold">{formatCurrency(totals.estimated ?? 0)}</p>
          </div>
          <div className="rounded-md border p-3">
            <p className="text-xs text-muted-foreground">Pending</p>
            <p className="text-lg font-semibold">{formatCurrency(totals.pending ?? 0)}</p>
          </div>
          <div className="rounded-md border p-3">
            <p className="text-xs text-muted-foreground">Approved / payable</p>
            <p className="text-lg font-semibold">{formatCurrency(totals.approved ?? 0)}</p>
          </div>
          <div className="rounded-md border p-3">
            <p className="text-xs text-muted-foreground">Paid</p>
            <p className="text-lg font-semibold">{formatCurrency(totals.paid ?? 0)}</p>
          </div>
          <div className="rounded-md border p-3">
            <p className="text-xs text-muted-foreground">Reversed</p>
            <p className="text-lg font-semibold text-destructive">
              {formatCurrency(totals.reversed ?? 0)}
            </p>
            {totals.overpaid > 0 && <p className="text-xs">Overpaid {formatCurrency(totals.overpaid)}</p>}
          </div>
        </div>
      ) : null}

      <section className="grid gap-2">
        <div className="flex items-center justify-between">
          <h2 className="font-medium">Rules</h2>
          {hasPermission("commission.manage") && hasPermission("payroll.approve") &&
            <Button size="sm" variant="outline" disabled={acting} onClick={() => void reviewReferrals()}>Review matured referrals</Button>}
          {owner && <Button size="sm" disabled={ruleDefaults.isFetching} onClick={() => void openRuleBuilder()}>
            New rule
          </Button>}
        </div>
        {rules === null ? (
          <Skeleton className="h-20 w-full" />
        ) : rules.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No commission rules yet.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left">
                <tr>
                  <th className="p-2 font-medium">Name</th>
                  <th className="p-2 font-medium">Method</th>
                  <th className="p-2 text-right font-medium">Rate</th>
                  <th className="p-2 font-medium">Status</th>
                  <th className="p-2" />
                </tr>
              </thead>
              <tbody>
                {rules.map((rule) => (
                  <tr key={rule.id} className="border-t">
                    <td className="p-2 font-medium">{rule.name}</td>
                    <td className="p-2 font-mono text-xs">{rule.calcMethod}</td>
                    <td className="p-2 text-right font-mono">
                      {rule.calcMethod.startsWith("fixed_")
                        ? formatCurrency(rule.rate)
                        : `${rule.rate}%`}
                    </td>
                    <td className="p-2">
                      <Badge variant={rule.isActive ? "default" : "secondary"}>
                        {rule.reviewState !== "published" ? rule.reviewState.replace("_", " ")
                          : rule.effectiveOn && rule.effectiveOn > new Date().toISOString().slice(0,10) ? `scheduled ${rule.effectiveOn}`
                            : rule.policy?.endsOn && rule.policy.endsOn < new Date().toISOString().slice(0,10) ? "expired"
                              : rule.isActive ? "active" : "paused"}
                      </Badge>
                    </td>
                    <td className="p-2 text-right">
                      {rule.planId ? <span className="text-sm text-muted-foreground">Managed by plan #{rule.planId}</span> : <>
                      {hasPermission("commission.manage") && (rule.reviewState === "published" || rule.reviewState === "draft") &&
                        <Button size="sm" variant="ghost" onClick={() => {
                          setSimulation(null);
                          setRevision({ rule, name: rule.name, rate: String(rule.rate), startsOn: rule.policy?.startsOn ?? "" });
                        }}>{rule.reviewState === "draft" ? "Edit draft" : "Draft revision"}</Button>}
                      {rule.reviewState === "published" && <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void toggleRule(rule)}
                      >
                        {rule.isActive ? "Deactivate" : "Activate"}
                      </Button>}
                      {rule.reviewState === "draft" && <Button size="sm" variant="outline" onClick={() => void publishRule(rule, "submit")}>Submit for review</Button>}
                      {rule.reviewState === "in_review" && <div className="flex justify-end gap-2">
                        <Button size="sm" variant="outline" onClick={() => void publishRule(rule, "return")}>Return to draft</Button>
                        <Button size="sm" onClick={() => void publishRule(rule, "publish")}>Publish</Button>
                      </div>}
                      {(rule.reviewState === "published" || rule.reviewState === "draft")
                        && <Button size="sm" variant="ghost" onClick={() => void publishRule(rule, "archive")}>Archive</Button>}
                      </>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <Dialog open={revision !== null} onOpenChange={(open) => { if (!open && !acting) setRevision(null); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>Commission plan revision</DialogTitle></DialogHeader>
          {revision && <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); void saveRevision(); }}>
            <Label htmlFor="commission-revision-name">Name</Label>
            <Input id="commission-revision-name" required maxLength={120} value={revision.name}
              onChange={(event) => setRevision({ ...revision, name: event.target.value })} />
            <Label htmlFor="commission-revision-rate">Rate</Label>
            <Input id="commission-revision-rate" required min="0.0001" step="0.0001" type="number" value={revision.rate}
              onChange={(event) => { setSimulation(null); setRevision({ ...revision, rate: event.target.value }); }} />
            <Label htmlFor="commission-revision-date">Effective from</Label>
            <Input id="commission-revision-date" type="date" value={revision.startsOn}
              onChange={(event) => setRevision({ ...revision, startsOn: event.target.value })} />
            {revision.rule.reviewState === "published" && hasPermission("products.view_cost") && <details className="rounded border p-2 text-sm">
              <summary>Simulate the rate on recorded earnings</summary>
              <div className="mt-2 grid grid-cols-2 gap-2">
                <div><Label htmlFor="commission-sim-from">From</Label><Input id="commission-sim-from" type="date" value={simulationDates.from}
                  onChange={(event) => { setSimulation(null); setSimulationDates({ ...simulationDates, from: event.target.value }); }} /></div>
                <div><Label htmlFor="commission-sim-to">To</Label><Input id="commission-sim-to" type="date" value={simulationDates.to}
                  onChange={(event) => { setSimulation(null); setSimulationDates({ ...simulationDates, to: event.target.value }); }} /></div>
              </div>
              <Button type="button" size="sm" variant="outline" className="mt-2" onClick={() => void previewRevision()}
                disabled={acting || !simulationDates.from || !simulationDates.to || !revision.rate}>Preview rate</Button>
              {simulation && <div className="mt-2" role="status">
                <p>{simulation.covered} awards reviewed · {simulation.missing} missing calculation evidence</p>
                <p>Recorded {formatCurrency(Number(simulation.recorded))} · Projected {formatCurrency(Number(simulation.projected))}</p>
                <p>Difference {formatCurrency(Number(simulation.difference))} before refunds and corrections.</p>
              </div>}
            </details>}
            <DialogFooter><Button type="submit" disabled={acting || !revision.name.trim()}>{acting ? "Saving…" : "Save draft"}</Button></DialogFooter>
          </form>}
        </DialogContent>
      </Dialog>

      <Dialog open={ruleFormOpen} onOpenChange={(open) => { setRuleFormOpen(open); if (!open) setProposed(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>New commission rule</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="rule-name">Name</Label>
              <Input
                id="rule-name"
                value={ruleForm.name}
                onChange={(e) => setRuleForm({ ...ruleForm, name: e.target.value })}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="rule-method">Method</Label>
              <select
                id="rule-method"
                className="rounded-md border bg-background p-2 text-sm"
                value={ruleForm.calcMethod}
                onChange={(e) => setRuleForm({ ...ruleForm, calcMethod: e.target.value })}
              >
                <option value="percentage_of_sales">% of sales</option>
                <option value="percentage_of_profit">% of profit (line total − cost)</option>
                <option value="percentage_of_contribution">% of contribution after recorded payment fees</option>
                <option value="fixed_per_sale">Fixed per sale</option>
                <option value="fixed_per_unit">Fixed per base unit</option>
              </select>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="rule-rate">
                {ruleForm.calcMethod.startsWith("fixed_") ? "Flat amount (৳)" : "Rate (%)"}
              </Label>
              <Input
                id="rule-rate"
                type="number"
                min={0}
                value={ruleForm.rate}
                onChange={(e) => setRuleForm({ ...ruleForm, rate: e.target.value })}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="rule-user">Salesperson</Label>
              <select
                id="rule-user"
                className="rounded-md border bg-background p-2 text-sm"
                value={ruleForm.userId}
                onChange={(e) => setRuleForm({ ...ruleForm, userId: e.target.value })}
              >
                <option value="">All salespeople</option>
                {users.map((user) => (
                  <option key={user.userId} value={user.userId}>
                    {user.fullName}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <details className="max-h-56 overflow-auto rounded border p-2 text-sm">
            <summary>Eligibility and stacking</summary>
            {rules?.length ? <label className="mt-2 grid gap-1">Copy calculation settings from a rule
              <select className="rounded border bg-background p-2" value="" onChange={(event) => {
                const template = rules.find((rule) => rule.id === Number(event.target.value));
                if (!template) return;
                const policy = template.policy;
                setRuleForm({ ...emptyRule, name: ruleForm.name, draft: true, calcMethod: template.calcMethod, rate: String(template.rate),
                  channel: policy?.channel ?? "", dueCollection: policy?.source === "due_collection",
                  minMarginPercent: String(policy?.minMarginPercent ?? ""), maxAmount: String(policy?.maxAmount ?? ""),
                  monthlyLimit: String(policy?.monthlyLimit ?? ""), stack: policy?.stack ?? false, paidAtCheckout: policy?.paidAtCheckout ?? false,
                  deferUntilPaid: policy?.deferUntilPaid ?? false, deferUntilDelivered: policy?.deferUntilDelivered ?? false,
                  earnByInstallment: policy?.earnByInstallment ?? false, includeFulfillmentCosts: policy?.includeFulfillmentCosts ?? false });
                setProposed(null);
              }}>
                <option value="">Choose a rule</option>
                {rules.map((rule) => <option key={rule.id} value={rule.id}>{rule.name} · #{rule.id}</option>)}
              </select>
            </label> : null}
            <div className="mt-2 grid grid-cols-2 gap-2">
              {(["productId", "variantId", "categoryId", "brandId", "customerGroupId", "locationId",
                "startsOn", "endsOn", "minMarginPercent", "maxAmount", "monthlyLimit"] as const).map((field) => {
                const label = { productId: "Product ID", variantId: "Variant ID", categoryId: "Category ID", brandId: "Brand ID",
                  customerGroupId: "Customer group ID", locationId: "Location ID", startsOn: "Effective from",
                  endsOn: "Effective through", minMarginPercent: "Minimum margin (%)", maxAmount: "Maximum commission", monthlyLimit: "Monthly limit per employee" }[field];
                return <div className="grid gap-1" key={field}><Label htmlFor={`rule-${field}`}>{label}</Label>
                  <Input id={`rule-${field}`} type={field.endsWith("On") ? "date" : "number"} min="0"
                    step={field.endsWith("Id") ? "1" : "0.01"} value={ruleForm[field]}
                    onChange={(event) => setRuleForm({ ...ruleForm, [field]: event.target.value })} />
                </div>;
              })}
              <div className="grid gap-1"><Label htmlFor="rule-channel">Channel</Label>
                <select id="rule-channel" className="rounded border bg-background p-2"
                  value={ruleForm.channel} onChange={(event) => setRuleForm({ ...ruleForm, channel: event.target.value })}>
                  <option value="">All channels</option><option value="pos">POS</option>
                  <option value="offline">Offline POS</option><option value="custom_storefront">Storefront</option>
                  <option value="woocommerce">WooCommerce</option>
                </select>
              </div>
              <div className="grid gap-1"><Label htmlFor="rule-assignees">Assigned user IDs</Label>
                <Input id="rule-assignees" placeholder="Example 12, 21" value={ruleForm.memberUserIds}
                  onChange={(event) => setRuleForm({ ...ruleForm, memberUserIds: event.target.value })} />
              </div>
              <div className="grid gap-1"><Label htmlFor="rule-clearance">Inventory clearance action ID</Label>
                <Input id="rule-clearance" type="number" min="1" value={ruleForm.clearanceActionId}
                  onChange={(event) => setRuleForm({ ...ruleForm, clearanceActionId: event.target.value })} />
              </div>
              <div className="grid gap-1"><Label htmlFor="rule-customer-outcome">Customer outcome</Label>
                <select id="rule-customer-outcome" className="rounded border bg-background p-2" value={ruleForm.customerOutcome}
                  onChange={(event) => setRuleForm({ ...ruleForm, customerOutcome: event.target.value as typeof ruleForm.customerOutcome })}>
                  <option value="">Any customer</option><option value="first_verified_purchase">First verified purchase</option>
                  <option value="repeat_purchase">Repeat purchase</option><option value="reactivation">Reactivation</option>
                  <option value="qualified_referral">Qualified referral after returns window</option>
                </select>
              </div>
              {ruleForm.customerOutcome === "reactivation" && <div className="grid gap-1">
                <Label htmlFor="rule-inactivity">Minimum inactive days</Label>
                <Input id="rule-inactivity" type="number" min="7" max="365" value={ruleForm.inactivityDays}
                  onChange={(event) => setRuleForm({ ...ruleForm, inactivityDays: event.target.value })} />
              </div>}
            </div>
            {(["draft", "dueCollection", "paidAtCheckout", "deferUntilPaid", "earnByInstallment", "deferUntilDelivered", "stack"] as const).map((field) => <label className="mt-2 flex gap-2" key={field}>
              <input type="checkbox" checked={ruleForm[field]}
                onChange={(event) => {
                  const checked = event.target.checked;
                  if (field === "dueCollection" && checked) {
                    setRuleForm({ ...ruleForm, dueCollection: true, calcMethod: "percentage_of_sales",
                      productId: "", categoryId: "", variantId: "", brandId: "", clearanceActionId: "", customerOutcome: "",
                      minMarginPercent: "", paidAtCheckout: false, deferUntilPaid: false, earnByInstallment: false,
                      deferUntilDelivered: false, includeFulfillmentCosts: false });
                  } else {
                    setRuleForm({ ...ruleForm, [field]: checked });
                  }
                }} />
              {{ draft: "Save as draft for review", dueCollection: "Customer due collection", paidAtCheckout: "Fully paid at checkout",
                deferUntilPaid: "Earn after full invoice payment", earnByInstallment: "Earn proportionally with each invoice payment",
                deferUntilDelivered: "Earn after online delivery or pickup",
                stack: "Stack with other rules" }[field]}
            </label>)}
            {ruleForm.calcMethod === "percentage_of_contribution" && <label className="mt-2 flex gap-2">
              <input type="checkbox" checked={ruleForm.includeFulfillmentCosts} onChange={(event) =>
                setRuleForm({ ...ruleForm, includeFulfillmentCosts: event.target.checked })} />
              Include confirmed online delivery and packaging costs
            </label>}
          </details>
          <DialogFooter>
            {hasPermission("products.view_cost") && <details className="grid gap-2 rounded border p-2 text-sm">
              <summary>Preview eligibility on past sales</summary>
              <div className="my-2 flex flex-wrap gap-2">
                <label>From <Input aria-label="Eligibility preview from" type="date" value={simulationDates.from}
                  onChange={(event) => { setProposed(null); setSimulationDates({ ...simulationDates, from: event.target.value }); }} /></label>
                <label>To <Input aria-label="Eligibility preview to" type="date" value={simulationDates.to}
                  onChange={(event) => { setProposed(null); setSimulationDates({ ...simulationDates, to: event.target.value }); }} /></label>
              </div>
              <Button size="sm" variant="outline" disabled={acting || !simulationDates.from || !simulationDates.to || !ruleForm.name.trim()}
                onClick={() => void previewEligibility()}>Preview proposed plan</Button>
              {proposed && <div className="mt-2 max-h-32 overflow-auto" role="status">
                <p>{proposed.covered} sale and employee matches · {proposed.missing} missing evidence</p>
                <p>Recorded {formatCurrency(Number(proposed.recorded))} · Proposed {formatCurrency(Number(proposed.projected))}</p>
                <p>Difference {formatCurrency(Number(proposed.difference))}</p>
                {proposed.grossAfterCommission !== null && <p>Gross profit after award {formatCurrency(Number(proposed.grossAfterCommission))}</p>}
                {proposed.breakdown.map((row) => <p key={`${row.userId}:${row.locationId}`}>
                  {users.find((user) => user.userId === row.userId)?.fullName ?? `Employee #${row.userId}`} · {row.locationId === null ? "No location" : `Location #${row.locationId}`} · {formatCurrency(Number(row.difference))}
                </p>)}
              </div>}
            </details>}
            <Button
              onClick={() => void createRule()}
              disabled={acting || ruleForm.name.trim() === ""}
            >
              {acting ? "Creating…" : "Create rule"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <section className="grid gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-medium">Entries</h2>
          {STATUS_FILTERS.map((filter) => (
            <Button
              key={filter}
              size="sm"
              variant={statusFilter === filter ? "default" : "outline"}
              onClick={() => setStatusFilter(filter)}
            >
              {filter}
            </Button>
          ))}
        </div>
        {batchEntries.length > 0 && <div className="flex flex-wrap items-center gap-2">
          {hasPermission("payroll.approve") && <Button size="sm" variant="outline"
            disabled={!batchEntries.every((entry) => entry.status === "pending" && !entry.reviewHeld)}
            onClick={() => setBatchMode("approval")}>Review batch approval</Button>}
          {hasPermission("payroll.pay") && <Button size="sm" variant="outline"
            disabled={!batchEntries.every((entry) => ["approved", "payable"].includes(entry.status) && !entry.reviewHeld && Number(entry.outstanding) > 0)}
            onClick={() => setBatchMode("settlement")}>Review batch settlement</Button>}
          <Button size="sm" variant="ghost" onClick={() => setBatchIds([])}>Clear selection</Button>
        </div>}
        {rows === null || rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No entries match.</p>
        ) : (
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left">
                <tr>
                  <th className="p-2 font-medium">When</th>
                  <th className="p-2 font-medium">Salesperson</th>
                  <th className="p-2 font-medium">Rule</th>
                  <th className="p-2 text-right font-medium">Amount</th>
                  <th className="p-2 font-medium">Status</th>
                  <th className="p-2" />
                </tr>
              </thead>
              <tbody>
                {rows.map((entry) => (
                  <tr key={entry.id} className="border-t">
                    <td className="p-2 text-xs text-muted-foreground">
                      {hasPermission("commission.manage") && <input type="checkbox" className="mr-2"
                        aria-label={`Select commission entry ${entry.id}`} checked={batchIds.includes(entry.id)}
                        onChange={(event) => setBatchIds((prior) => event.target.checked
                          ? [...prior, entry.id] : prior.filter((id) => id !== entry.id))} />}
                      {new Date(entry.createdAt).toLocaleDateString()}
                    </td>
                    <td className="p-2">{entry.salespersonName}</td>
                    <td className="p-2 text-xs">
                      <details>
                        <summary>{entry.ruleName}</summary>
                        <p>Entry #{entry.id} · Sale #{entry.saleId} · {entry.calcMethod.replaceAll("_", " ")} · rate {entry.rate}</p>
                        {entry.shareBps != null && <p>Attribution {entry.shareBps / 100}%</p>}
                        {entry.reason && <p>{entry.reason}</p>}
                        {Number(entry.settled) > 0 && <p>Settled {formatCurrency(Number(entry.settled))}</p>}
                        {Number(entry.overpaid) > 0 && <p>Overpaid {formatCurrency(Number(entry.overpaid))}</p>}
                        <CommissionRisk entryId={entry.id} />
                        <CommissionEntryActions entry={entry} onChange={() => void load()} />
                      </details>
                    </td>
                    <td className="p-2 text-right font-mono">
                      {formatCurrency(Number(entry.amount))}
                    </td>
                    <td className="p-2">
                      <Badge
                        variant={
                          entry.status === "paid"
                            ? "default"
                            : entry.status === "reversed"
                              ? "destructive"
                              : "secondary"
                        }
                      >
                        {entry.reviewHeld ? "Held for review" : entry.status}
                      </Badge>
                    </td>
                    <td className="p-2 text-right">
                      {entry.status === "pending" && !entry.reviewHeld ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={acting}
                          onClick={() => setApproval(entry)}
                        >
                          Approve
                        </Button>
                      ) : (entry.status === "approved" || entry.status === "payable") && !entry.reviewHeld && Number(entry.outstanding) > 0 ? (
                        <Button size="sm" disabled={acting} onClick={() => void openSettlement(entry)}>
                          Record payment
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={() => setShowPrograms((show) => !show)}>
          {showPrograms ? "Hide incentives and disputes" : "Incentives and disputes"}
        </Button>
      </section>
      {showPrograms && <><CommissionRuleDefaults /><CommissionPlans rules={rules ?? []} onPublish={() => void load()} />
        <CommissionPrograms /><CommissionPeriodReview /><CommissionDisputes /></>}
      <PerformanceScorecard />
      <ConfigurableScorecards />
      <CommissionLeaderboard settings />
      <CommissionRiskQueue />
      <CommissionRecommendations />
      {batchMode && <CommissionBatchDialog entries={batchEntries} mode={batchMode}
        close={() => setBatchMode(null)} saved={() => { setBatchIds([]); void load(); }} />}
      <Dialog open={approval !== null} onOpenChange={(open) => {
        if (!open && !acting) { setApproval(null); setDueOn(""); }
      }}>
        <DialogContent>
          {approval && <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); void approve(approval); }}>
            <DialogHeader><DialogTitle>Approve commission for {approval.salespersonName}</DialogTitle></DialogHeader>
            <Label htmlFor="commission-payment-due-on">Expected payment date (optional)</Label>
            <Input id="commission-payment-due-on" type="date" value={dueOn} onChange={(event) => setDueOn(event.target.value)} />
            <DialogFooter><Button type="submit" disabled={acting}>Approve</Button></DialogFooter>
          </form>}
        </DialogContent>
      </Dialog>
      <Dialog open={settlement !== null} onOpenChange={(open) => { if (!open && !acting) setSettlement(null); }}>
        <DialogContent>
          {settlement && <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); void settle(); }}>
            <DialogHeader><DialogTitle>Record commission payment</DialogTitle></DialogHeader>
            <p className="text-sm text-muted-foreground">Outstanding {formatCurrency(Number(settlement.entry.outstanding))}</p>
            <Label htmlFor="commission-payment-amount">Amount already paid</Label>
            <Input id="commission-payment-amount" required type="number" min="0.01" step="0.01"
              max={settlement.entry.outstanding} value={settlement.amount}
              onChange={(event) => setSettlement({ ...settlement, amount: event.target.value })} />
            <Label htmlFor="commission-payment-account">Payment account</Label>
            <select id="commission-payment-account" className="rounded-md border bg-background p-2" required
              value={settlement.accountId} onChange={(event) => setSettlement({ ...settlement, accountId: event.target.value })}>
              <option value="">Select an account</option>
              {accounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
            </select>
            <Label htmlFor="commission-payment-reference">Payment reference</Label>
            <Input id="commission-payment-reference" required maxLength={120} value={settlement.reference}
              onChange={(event) => setSettlement({ ...settlement, reference: event.target.value })} />
            <DialogFooter><Button type="submit" disabled={acting}>Record payment</Button></DialogFooter>
          </form>}
        </DialogContent>
      </Dialog>
    </div>
  );
}
