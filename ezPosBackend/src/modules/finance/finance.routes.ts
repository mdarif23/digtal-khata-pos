import { raw, Router } from "express";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { getAssignedLocationScope } from "../../middleware/location.js";
import { sendSafeError } from "../../utils/safeError.js";
import { listOpenRefundPayouts } from "../sales/refundAllocations.service.js";
import { discrepancyKinds, listPaymentDiscrepancies } from "./paymentDiscrepancies.service.js";
import { listOperationalExceptions, operationalExceptionPermissions, operationalExceptionViews } from "./operationalExceptions.js";
import {
  callerHasPermission,
  requirePermission,
  requireAnyPermission,
} from "../../middleware/permissions.js";
import * as ctrl from "./finance.controller.js";
import * as ownerCtrl from "./finance.owner.controller.js";
import * as payrollCtrl from "./finance.payroll.controller.js";
import * as overviewCtrl from "./finance.overview.controller.js";
import * as toolsCtrl from "./finance.tools.controller.js";
import * as reportsCtrl from "./finance.reports.controller.js";
import * as cardReview from "./cardCheckoutReview.controller.js";
import * as sslcommerzPayouts from "./sslcommerzPayouts.controller.js";
import { MAX_NATIVE_SETTLEMENT_BYTES } from "./sslcommerzNativeSettlement.js";
import * as paymentCtrl from "./finance.paymentAccounts.controller.js";
import * as calendarCtrl from "./finance.calendar.controller.js";
import * as forecastCtrl from "./finance.forecast.controller.js";
import * as cashRiskCtrl from "./finance.cashRisk.controller.js";
import * as scenarioCtrl from "./finance.scenario.controller.js";
import * as planningCtrl from "./finance.planning.controller.js";
import * as intelligenceCtrl from "./finance.intelligence.controller.js";

/**
 * Finance & Growth routes (Stage 3: ledger foundation). Business-scoped via
 * requireBusinessContext; location middleware intentionally omitted — the
 * ledger is business-level (line-level location dimensions are validated in
 * the services). Writes require an active subscription (requireFullAccess).
 */
const router = Router();

const read = [requireAuth, requireBusinessContext()] as const;
const write = [...read, requireFullAccess] as const;
const reconcile = requirePermission("finance.reconcile.manage");
const postPayoutJournal = requirePermission("finance.journal.post");
router.get("/api/finance/operational-exceptions", ...read, reconcile, async (req, res) => {
  const filters = z.object({
    view: z.enum(operationalExceptionViews),
    days: z.coerce.number().int().min(1).max(90).default(30),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
  }).safeParse(req.query);
  if (!filters.success) {
    res.status(400).json({ message: "Invalid operational exception filters." });
    return;
  }
  if (!callerHasPermission(req, operationalExceptionPermissions[filters.data.view])) {
    res.status(403).json({ message: "You do not have permission to review this source." });
    return;
  }
  try {
    res.json(await listOperationalExceptions(getBusinessId(req), await getAssignedLocationScope(req), filters.data));
  } catch (error) {
    sendSafeError(res, error, "Unable to load operational exceptions.");
  }
});
router.get("/api/finance/payment-discrepancies", ...read, reconcile, async (req, res) => {
  const filters = z.object({
    kind: z.enum(discrepancyKinds),
    days: z.coerce.number().int().min(1).max(90).default(30),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
  }).safeParse(req.query);
  if (!filters.success) {
    res.status(400).json({ message: "Invalid payment discrepancy filters." });
    return;
  }
  try {
    res.json(await listPaymentDiscrepancies(getBusinessId(req), await getAssignedLocationScope(req), filters.data));
  } catch (error) {
    sendSafeError(res, error, "Unable to load payment discrepancies.");
  }
});
router.get("/api/finance/refund-payouts", ...read, reconcile, async (req, res) => {
  const page = z.coerce.number().int().min(1).max(10_000).default(1).safeParse(req.query.page);
  if (!page.success) {
    res.status(400).json({ message: "Invalid payout page." });
    return;
  }
  try {
    const locations = await getAssignedLocationScope(req);
    res.json(await listOpenRefundPayouts(getBusinessId(req), locations, page.data));
  } catch (error) {
    sendSafeError(res, error, "Unable to load refund payouts.");
  }
});
router.get("/api/finance/steadfast-cod-refunds", ...read, reconcile, sslcommerzPayouts.listCodRefundQueue);
const bulkCodRefundPath = "/api/finance/steadfast-cod-refunds/bulk";
router.post(`${bulkCodRefundPath}/approval`, ...write, reconcile, (req, res) => sslcommerzPayouts.changeCodRefundBatch(req, res, "approval"));
for (const action of ["claim", "post"] as const) {
  router.post(`${bulkCodRefundPath}/${action}`, ...write, reconcile, postPayoutJournal,
    (req, res) => sslcommerzPayouts.changeCodRefundBatch(req, res, action));
}
router.post(`${bulkCodRefundPath}/bank-confirmations`, ...write, reconcile, postPayoutJournal, sslcommerzPayouts.importCodRefundConfirmations);
router.post(`${bulkCodRefundPath}/bank-confirmations/preview`, ...read, reconcile, postPayoutJournal, sslcommerzPayouts.previewCodRefundConfirmations);
router.get(`${bulkCodRefundPath}/bank-confirmations/history`, ...read, reconcile, sslcommerzPayouts.listCodRefundConfirmationImports);
router.get(`${bulkCodRefundPath}/bank-confirmations/history/staff`, ...read, reconcile, sslcommerzPayouts.listCodRefundConfirmationImportStaff);
router.get(`${bulkCodRefundPath}/bank-confirmations/history/:batchId/rejections`, ...read, reconcile,
  sslcommerzPayouts.exportCodRefundConfirmationImportRejections);
router.get("/api/finance/steadfast-cod-refunds/my-follow-ups", ...read, sslcommerzPayouts.listMyCodRefundQueue);
router.get("/api/finance/steadfast-cod-refunds/my-follow-ups/:lineId", ...read, sslcommerzPayouts.getMyCodRefundFollowUp);
router.patch("/api/finance/steadfast-cod-refunds/my-follow-ups/:lineId", ...write, sslcommerzPayouts.updateMyCodRefundFollowUp);
router.post("/api/finance/steadfast-cod-refunds/my-follow-ups/:lineId/complete", ...write, sslcommerzPayouts.completeMyCodRefundFollowUp);
router.get("/api/finance/steadfast-cod-refunds/staff", ...read, reconcile, sslcommerzPayouts.listCodRefundStaff);
router.get("/api/finance/steadfast-cod-refunds/:lineId/follow-up", ...read, reconcile, sslcommerzPayouts.getCodRefundFollowUp);
router.patch("/api/finance/steadfast-cod-refunds/:lineId/follow-up", ...write, reconcile, sslcommerzPayouts.updateCodRefundFollowUp);
router.get("/api/finance/steadfast-payouts/refund-accounts", ...read, reconcile, sslcommerzPayouts.postingAccounts);
for (const provider of ["sslcommerz", "steadfast"] as const) {
  const path = `/api/finance/${provider}-payouts`;
  router.get(path, ...read, reconcile, (req, res) => sslcommerzPayouts.list(req, res, provider));
  router.get(`${path}/posting-accounts`, ...read, reconcile, postPayoutJournal, sslcommerzPayouts.postingAccounts);
  router.get(`${path}/templates/:kind`, ...read, reconcile, (req, res) => sslcommerzPayouts.template(req, res, provider));
  router.get(`${path}/:id`, ...read, reconcile, (req, res) => sslcommerzPayouts.detail(req, res, provider));
  router.post(`${path}/imports`, ...write, reconcile, (req, res) => sslcommerzPayouts.importCsv(req, res, provider));
  router.post(`${path}/native-settlement`, ...write, reconcile,
    raw({ type: "application/octet-stream", limit: MAX_NATIVE_SETTLEMENT_BYTES, inflate: false }),
    (req, res) => sslcommerzPayouts.importNativeSettlement(req, res, provider));
  router.post(`${path}/:id/rematch`, ...write, reconcile, (req, res) => sslcommerzPayouts.rematch(req, res, provider));
  router.post(`${path}/:id/approval`, ...write, reconcile, (req, res) => sslcommerzPayouts.setApproval(req, res, provider));
  router.post(`${path}/:id/post`, ...write, reconcile, postPayoutJournal, (req, res) => sslcommerzPayouts.post(req, res, provider));
}
router.post("/api/finance/steadfast-payouts/:id/reversal/approval", ...write, reconcile, sslcommerzPayouts.setReversalApproval);
router.post("/api/finance/steadfast-payouts/:id/reversal/post", ...write, reconcile, requirePermission("finance.journal.reverse"), sslcommerzPayouts.postReversal);
const codRefundPath = "/api/finance/steadfast-payouts/:id/lines/:lineId/refund";
router.post(`${codRefundPath}/approval`, ...write, reconcile, (req, res) => sslcommerzPayouts.changeCodRefund(req, res, "approval"));
router.post(`${codRefundPath}/reversal/approval`, ...write, reconcile, (req, res) => sslcommerzPayouts.changeCodRefund(req, res, "reversal/approval"));
router.post(`${codRefundPath}/reversal/post`, ...write, reconcile, requirePermission("finance.journal.reverse"),
  (req, res) => sslcommerzPayouts.changeCodRefund(req, res, "reversal/post"));
for (const action of ["claim", "release", "post"] as const) {
  router.post(`${codRefundPath}/${action}`, ...write, reconcile, postPayoutJournal, (req, res) => sslcommerzPayouts.changeCodRefund(req, res, action));
}
router.get("/api/finance/card-checkout-reviews", ...read, reconcile, cardReview.list);
router.post("/api/finance/card-checkout-reviews/:checkoutId/retry", ...write, reconcile, cardReview.retry);
router.post("/api/finance/card-checkout-reviews/:checkoutId/external-refund", ...write, reconcile, cardReview.recordRefund);

// Status & activation
router.get("/api/finance/status", ...read, requireAnyPermission(["finance.view", "finance.overview.view"]), ctrl.getStatus);
router.post("/api/finance/activation", ...write, requirePermission("finance.activation.manage"), ctrl.activate);

// Financial overview, cash flow & growth analytics (Stage 6)
router.get("/api/finance/overview", ...read, requireAnyPermission(["finance.overview.view", "finance.profit.view"]), overviewCtrl.getOverview);
router.get("/api/finance/cash-flow", ...read, requirePermission("finance.overview.view"), overviewCtrl.getCashFlowReport);
router.get("/api/finance/cash-position", ...read, requirePermission("finance.overview.view"), overviewCtrl.getCashPositionReport);
router.get("/api/finance/calendar", ...read, requirePermission("finance.overview.view"), calendarCtrl.list);
router.patch("/api/finance/calendar/:kind/:id/due-date", ...write, requirePermission("finance.overview.view"), calendarCtrl.schedule);
router.post("/api/finance/calendar/recurring-expense/:id/reconcile", ...write, requirePermission("finance.overview.view"),
  requirePermission("expenses.edit"), calendarCtrl.reconcileExpense);
router.get("/api/finance/cash-flow/actual", ...read, requirePermission("finance.overview.view"), overviewCtrl.getActualCashFlowReport);
router.get("/api/finance/forecasts", ...read, requirePermission("finance.overview.view"), forecastCtrl.preview);
router.get("/api/finance/cash-risk", ...read, requirePermission("*"), cashRiskCtrl.load);
router.put("/api/finance/cash-risk/policy", ...write, requirePermission("*"), cashRiskCtrl.save);
router.get("/api/finance/scenarios", ...read, requirePermission("*"), scenarioCtrl.list);
router.post("/api/finance/scenarios/preview", ...read, requirePermission("*"), scenarioCtrl.preview);
router.post("/api/finance/scenarios", ...write, requirePermission("*"), scenarioCtrl.save);
router.post("/api/finance/planning/preview", ...read, requirePermission("*"), planningCtrl.preview);
router.get("/api/finance/planning/stock", ...read, requirePermission("*"), planningCtrl.stock);
router.get("/api/finance/intelligence", ...read, requirePermission("*"), intelligenceCtrl.overview);
router.get("/api/finance/intelligence/backtest", ...read, requirePermission("*"), intelligenceCtrl.snapshotBacktest);
router.get("/api/finance/forecasts/backtest", ...read, requirePermission("finance.overview.view"), forecastCtrl.backtest);
router.get("/api/finance/forecasts/snapshots", ...read, requirePermission("finance.overview.view"), forecastCtrl.list);
router.post("/api/finance/forecasts/snapshots", ...write, requirePermission("finance.overview.view"), forecastCtrl.save);
router.get("/api/finance/forecasts/snapshots/:id", ...read, requirePermission("finance.overview.view"), forecastCtrl.snapshot);
router.get("/api/finance/forecasts/snapshots/:id/comparison", ...read, requirePermission("finance.overview.view"), forecastCtrl.comparison);
router.get("/api/finance/growth", ...read, requirePermission("finance.profit.view"), overviewCtrl.getGrowth);

// Loans, assets & depreciation, balance sheet (Stage 7)
router.get("/api/finance/loans", ...read, requirePermission("loans.view"), toolsCtrl.listLoans);
router.get("/api/finance/financing", ...read, requirePermission("loans.view"), intelligenceCtrl.financing);
router.put("/api/finance/loans/:id/schedule", ...write, requirePermission("loans.manage"), intelligenceCtrl.saveFinancing);
router.post("/api/finance/loans", ...write, requirePermission("loans.manage"), toolsCtrl.createLoan);
router.get("/api/finance/loans/:id/repayments", ...read, requirePermission("loans.view"), toolsCtrl.listRepayments);
router.post("/api/finance/loans/:id/repayments", ...write, requirePermission("loans.manage"), toolsCtrl.recordRepayment);

router.get("/api/finance/assets", ...read, requirePermission("finance.assets.view"), toolsCtrl.listAssets);
router.post("/api/finance/assets", ...write, requirePermission("finance.assets.manage"), toolsCtrl.createAsset);
router.post("/api/finance/assets/depreciation/run", ...write, requirePermission("finance.assets.manage"), toolsCtrl.runDepreciation);

router.get("/api/finance/balance-sheet", ...read, requirePermission("finance.overview.view"), toolsCtrl.getBalanceSheet);

// Reports, reconciliation & audit trail (Stage 8). CSV via ?format=csv.
router.get("/api/finance/reports/pnl", ...read, requirePermission("finance.profit.view"), reportsCtrl.getPnl);
router.get("/api/finance/reports/owner-investments", ...read, requirePermission("finance.investment.view"), reportsCtrl.getOwnerInvestments);
router.get("/api/finance/reports/owner-withdrawals", ...read, requirePermission("finance.withdrawal.view"), reportsCtrl.getOwnerWithdrawals);
router.get("/api/finance/reports/profit-allocations", ...read, requirePermission("finance.profit.view"), reportsCtrl.getProfitAllocations);
router.get("/api/finance/reports/retained-earnings", ...read, requirePermission("finance.profit.view"), reportsCtrl.getRetainedEarnings);
router.get("/api/finance/reports/payroll", ...read, requirePermission("payroll.view"), reportsCtrl.getPayrollReport);
router.get("/api/finance/reports/salary-outstanding", ...read, requirePermission("payroll.view"), reportsCtrl.getSalaryOutstanding);
router.get("/api/finance/reports/loan-outstanding", ...read, requirePermission("loans.view"), reportsCtrl.getLoanOutstanding);
router.get("/api/finance/reports/budget-variance", ...read, requirePermission("budget.view"), reportsCtrl.getBudgetVariance);
router.get("/api/finance/reports/transactions", ...read, requirePermission("finance.journal.view"), reportsCtrl.getTransactions);
router.get("/api/finance/reconciliation", ...read, requirePermission("finance.reconcile.manage"), reportsCtrl.getReconciliation);
router.get("/api/finance/audit-log", ...read, requireAnyPermission(["finance.journal.view", "finance.view"]), reportsCtrl.getAuditTrail);

// Chart of accounts
router.get("/api/finance/accounts", ...read, requireAnyPermission(["finance.journal.view", "finance.accounts.manage"]), ctrl.listAccounts);
router.post("/api/finance/accounts", ...write, requirePermission("finance.accounts.manage"), ctrl.createAccount);
router.patch("/api/finance/accounts/:id", ...write, requirePermission("finance.accounts.manage"), ctrl.updateAccount);
router.post("/api/finance/accounts/:id/archive", ...write, requirePermission("finance.accounts.manage"), ctrl.archiveAccount);
router.get("/api/finance/accounts/balances", ...read, requirePermission("finance.journal.view"), ctrl.getBalances);

// Payment accounts (cash / bank / MFS)
router.get("/api/finance/payment-accounts", ...read, requireAnyPermission(["finance.journal.view", "finance.accounts.manage"]), ctrl.listPaymentAccounts);
router.post("/api/finance/payment-accounts", ...write, requirePermission("finance.accounts.manage"), ctrl.createPaymentAccount);
router.patch("/api/finance/payment-accounts/:id", ...write, requirePermission("finance.accounts.manage"), ctrl.updatePaymentAccount);
router.get("/api/finance/payment-account-balances", ...read, requirePermission("finance.journal.view"), paymentCtrl.listBalances);
router.get("/api/finance/payment-accounts/:id/reconciliations", ...read, reconcile, paymentCtrl.listChecks);
router.post("/api/finance/payment-accounts/:id/reconciliations", ...write, reconcile, paymentCtrl.recordCheck);
router.get("/api/finance/payment-method-mappings", ...read, requirePermission("finance.accounts.manage"), paymentCtrl.listMappings);
router.put("/api/finance/payment-method-mappings", ...write, requirePermission("finance.accounts.manage"), paymentCtrl.setMapping);
router.post("/api/finance/account-transfers", ...write, requirePermission("finance.accounts.manage"), postPayoutJournal, paymentCtrl.recordTransfer);

// Journal
router.get("/api/finance/journal-entries", ...read, requirePermission("finance.journal.view"), ctrl.listEntries);
router.get("/api/finance/journal-entries/:id", ...read, requirePermission("finance.journal.view"), ctrl.getEntry);
router.post("/api/finance/journal-entries", ...write, requirePermission("finance.journal.post"), ctrl.createEntry);
router.patch("/api/finance/journal-entries/:id", ...write, requirePermission("finance.journal.post"), ctrl.updateDraft);
router.post("/api/finance/journal-entries/:id/post", ...write, requirePermission("finance.journal.post"), ctrl.postDraft);
router.delete("/api/finance/journal-entries/:id", ...write, requirePermission("finance.journal.post"), ctrl.deleteDraft);
router.post("/api/finance/journal-entries/:id/reverse", ...write, requirePermission("finance.journal.reverse"), ctrl.reverseEntry);

// Periods
router.get("/api/finance/periods", ...read, requirePermission("finance.journal.view"), ctrl.listPeriods);
router.post("/api/finance/periods/:id/close", ...write, requirePermission("finance.period.close"), ctrl.closePeriod);
router.post("/api/finance/periods/:id/reopen", ...write, requirePermission("finance.period.reopen"), ctrl.reopenPeriod);

// Trial balance
router.get("/api/finance/trial-balance", ...read, requirePermission("finance.journal.view"), ctrl.getTrialBalance);

// ---------------------------------------------------------------------------
// Owner finance (Stage 4): owners, capital transactions, profit allocations.
// Investment/withdrawal management is deliberately separate from viewing —
// cashier roles hold none of these keys.
// ---------------------------------------------------------------------------

const ownerRead = [requireAuth, requireBusinessContext()] as const;
const ownerWrite = [...ownerRead, requireFullAccess] as const;

router.get("/api/finance/owners", ...ownerRead, requireAnyPermission(["finance.investment.view", "finance.withdrawal.view", "finance.profit.view"]), ownerCtrl.listOwners);
router.post("/api/finance/owners", ...ownerWrite, requirePermission("finance.investment.manage"), ownerCtrl.createOwner);
router.patch("/api/finance/owners/:id", ...ownerWrite, requirePermission("finance.investment.manage"), ownerCtrl.updateOwner);

router.get("/api/finance/capital-transactions", ...ownerRead, requireAnyPermission(["finance.investment.view", "finance.withdrawal.view"]), ownerCtrl.listCapitalTransactions);
router.post("/api/finance/capital-transactions", ...ownerWrite, requirePermission("finance.investment.manage"), ownerCtrl.recordCapitalTransaction);
router.get("/api/finance/capital-summary", ...ownerRead, requireAnyPermission(["finance.investment.view", "finance.withdrawal.view"]), ownerCtrl.getCapitalSummary);

router.get("/api/finance/profit", ...ownerRead, requirePermission("finance.profit.view"), ownerCtrl.getProfit);
router.get("/api/finance/profit-allocations", ...ownerRead, requirePermission("finance.profit.view"), ownerCtrl.listAllocations);
router.post("/api/finance/profit-allocations", ...ownerWrite, requirePermission("finance.profit.allocate"), ownerCtrl.createAllocation);
router.post("/api/finance/profit-allocations/:id/reverse", ...ownerWrite, requirePermission("finance.profit.allocate"), ownerCtrl.reverseAllocation);
router.post("/api/finance/profit-allocations/lines/:id/realize", ...ownerWrite, requirePermission("finance.profit.allocate"), ownerCtrl.realizeAllocationLine);

// ---------------------------------------------------------------------------
// Staff & Payroll (Stage 5): employees, structures, advances, periods,
// payments, payslips. Cashier roles hold no payroll keys.
// ---------------------------------------------------------------------------

const payrollRead = [requireAuth, requireBusinessContext()] as const;
const payrollWrite = [...payrollRead, requireFullAccess] as const;

router.get("/api/payroll/employees", ...payrollRead, requirePermission("payroll.view"), payrollCtrl.listEmployees);
router.get("/api/payroll/employees/:id", ...payrollRead, requirePermission("payroll.view"), payrollCtrl.getEmployee);
router.post("/api/payroll/employees", ...payrollWrite, requirePermission("payroll.manage"), payrollCtrl.createEmployee);
router.patch("/api/payroll/employees/:id", ...payrollWrite, requirePermission("payroll.manage"), payrollCtrl.updateEmployee);
router.post("/api/payroll/employees/:id/salary-structures", ...payrollWrite, requirePermission("payroll.manage"), payrollCtrl.createSalaryStructure);
router.post("/api/payroll/employees/:id/advances", ...payrollWrite, requirePermission("payroll.manage"), payrollCtrl.giveAdvance);
router.get("/api/payroll/employees/:id/advances", ...payrollRead, requirePermission("payroll.view"), payrollCtrl.listAdvances);

router.get("/api/payroll/periods", ...payrollRead, requirePermission("payroll.view"), payrollCtrl.listPeriods);
router.get("/api/payroll/periods/:id", ...payrollRead, requirePermission("payroll.view"), payrollCtrl.getPeriod);
router.post("/api/payroll/periods", ...payrollWrite, requirePermission("payroll.process"), payrollCtrl.createPeriod);
router.patch("/api/payroll/periods/:id/records/:recordId", ...payrollWrite, requirePermission("payroll.process"), payrollCtrl.updateRecord);
router.post("/api/payroll/periods/:id/approve", ...payrollWrite, requirePermission("payroll.approve"), payrollCtrl.approvePeriod);
router.post("/api/payroll/periods/:id/cancel", ...payrollWrite, requirePermission("payroll.approve"), payrollCtrl.cancelPeriod);
router.post("/api/payroll/periods/:id/reopen", ...payrollWrite, requirePermission("payroll.approve"), payrollCtrl.reopenPeriod);

router.post("/api/payroll/records/:recordId/payments", ...payrollWrite, requirePermission("payroll.pay"), payrollCtrl.recordPayment);
router.post("/api/payroll/payments/:id/void", ...payrollWrite, requirePermission("payroll.pay"), payrollCtrl.voidPayment);
router.get("/api/payroll/records/:recordId/payslip", ...payrollRead, requirePermission("payroll.view"), payrollCtrl.getPayslip);

export default router;
