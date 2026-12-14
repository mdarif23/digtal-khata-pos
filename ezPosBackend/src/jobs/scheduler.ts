import {scheduleNightly} from "../modules/integrations/nightly.js";
import { storeAlerts } from "../modules/storefronts/operations.js";
import { retention, conversions } from "../modules/storefronts/retention.js";
import { sweep as sweepMedia } from "../modules/productImages/assets.js";
import { runInventoryHealthSweeps } from "../modules/inventoryHealth/inventoryHealth.monitor.js";
import { runInventoryForecastSweeps } from "../modules/demandAnalytics/forecastJobs.service.js";
import { runTransferDraftSweeps } from "../modules/stockTransfers/transferAutomation.service.js";
import { expireTransferReservations } from "../modules/stockTransfers/stockTransfers.service.js";
import { env } from "../config/env.js";
import { runSubscriptionSweeps } from "./subscriptionJobs.js";
import { independentSweep } from "./independentSweep.js";
import { sweepExpiredPickups } from "../modules/commerce/pickup.service.js";
import { sweepExpiredReservations, runCommerceSweeps } from "./commerceJobs.js";
import { processSyncJobs } from "../modules/integrations/integrations.service.js";
import { runIntegrationSweeps } from "./integrationJobs.js";
import {monitorWebhooks} from "../modules/webhooks/monitor.js";
import {webhookRetention} from "../modules/webhooks/retention.js";
import { processWebhookDeliveries } from "../modules/webhooks/webhookDelivery.service.js";
import { generateDueExpensesForAllBusinesses } from "../modules/expenses/expenses.templates.service.js";
import { runBackupSweeps } from "../modules/backups/backups.service.js";
import { runBudgetAlertSweeps } from "../modules/expenses/expenses.budgets.alerts.js";
import { runCashRiskSweep } from "../modules/finance/finance.cashRisk.service.js";
import { runAssetDepreciationSweeps } from "../modules/finance/finance.tools.service.js";
import { runLoyaltyExpirySweep } from "../services/loyalty.js";
import { runStoreCreditExpirySweep } from "../services/storeCredit.js";
import { runQuotationExpirySweep } from "../modules/quotations/quotations.service.js";
import { runCampaignDispatch } from "../modules/customerIntelligence/customerCampaignDispatch.js";
import { sendStorefrontNotices } from "../modules/commerce/storefrontNotices.js";
import { runCommsRetrySweep, runDueReminderSweep } from "../services/comms.js";
import { runDemandStaleSweep } from "../modules/demandTracker/demandNotifications.js";
import { runSteadfastRefundReminderSweep } from "../modules/finance/steadfastCodRefundReminders.js";
import { runPriceScheduleSweep } from "../modules/pricing/pricing.schedules.js";
import { runRefundPayoutSweep } from "../modules/sales/refundAllocations.service.js";
import { runLossPreventionSweep } from "../modules/lossPrevention/detection.worker.js";
import { runSupplierQuotationExpiryAlerts } from "../modules/procurement/procurementIntelligence.opportunities.js";
import { runSupplierRiskSweep } from "../modules/procurement/supplierRisk.service.js";
import { runCommissionAlertSweep } from "../modules/commission/commission.alerts.js";
import { runAssistantBriefings } from "../modules/aiAssistant/aiBriefings.js";
import { expireDraftPreviews } from "../modules/aiAssistant/aiDrafts.js";

/**
 * In-process scheduler: sweeps subscription lifecycle jobs on a fixed
 * interval. Fine for a single instance; before horizontal scaling, move to
 * a dedicated worker (the sweeps themselves are SKIP LOCKED-safe already).
 */
let timer: NodeJS.Timeout | null = null;
let running = false;
const storeTasks = [
 [60000,independentSweep("webhook monitoring",monitorWebhooks)],
 [3600000,independentSweep("webhook retention",webhookRetention)],
 [60000,independentSweep("nightly reconciliation",async()=>{await scheduleNightly();await processSyncJobs(new Date(),"nightly");})],
  [15000, independentSweep("outgoing events", () => processWebhookDeliveries())],
  [15000, independentSweep("WooCommerce exports", () => runIntegrationSweeps())],
  [15000, independentSweep("WooCommerce order recovery", () => processSyncJobs(new Date(), "orders"))],
  [60000, independentSweep("channel holds", () => sweepExpiredReservations(new Date()))],
  [60_000, independentSweep("hosted deadlines", () => sweepExpiredReservations(new Date(), true))],
  [60_000, independentSweep("pickup deadlines", () => sweepExpiredPickups(new Date()))],
  [60_000, independentSweep("store notices", sendStorefrontNotices)],
  [300_000, independentSweep("store alerts", () => storeAlerts())],
  [300_000, independentSweep("store conversions", conversions)],
  [300_000, independentSweep("store retention", retention)],
] as const;
let storeTimers: NodeJS.Timeout[] = [];
let lossPreventionTimer: NodeJS.Timeout | null = null;
let lossPreventionRunning = false;

export function startScheduler(): void {
  if (!env.jobsEnabled) {
    console.info("Background jobs disabled (JOBS_ENABLED=false).");
    return;
  }
  if (timer) return;
  // Catch up after restarts. Deadline sweeps take sale locks with SKIP LOCKED,
  // including when the ordinary commerce sweep or admin catch-up is in progress.
  storeTimers = storeTasks.map(([ms, run]) => {
    void run();
    return setInterval(run, ms);
  });
  const intervalMs = env.jobsIntervalMinutes * 60 * 1000;
  timer = setInterval(() => {
    if (running) return; // never overlap sweeps
    running = true;
    const jobs = [
      runSubscriptionSweeps(),
      runCommerceSweeps(),
      generateDueExpensesForAllBusinesses(),
      runBackupSweeps(),
      runBudgetAlertSweeps(),
      runAssetDepreciationSweeps(),
      runLoyaltyExpirySweep(null),
      runStoreCreditExpirySweep(null),
      runQuotationExpirySweep(),
      runDueReminderSweep(),
      runCommsRetrySweep(),
      runCampaignDispatch(),
      runDemandStaleSweep(),
      runInventoryHealthSweeps(),
      runInventoryForecastSweeps(),
      runTransferDraftSweeps(),
      expireTransferReservations(),
      runSteadfastRefundReminderSweep(),
      runPriceScheduleSweep(),
      runRefundPayoutSweep(),
      runSupplierRiskSweep(),
      runSupplierQuotationExpiryAlerts(),
      runCashRiskSweep(),
      runCommissionAlertSweep(),
      runAssistantBriefings(),
      sweepMedia(),
      ...(env.aiAssistantMockEnabled ? [expireDraftPreviews()] : []),
    ] as const;
    // Keep the overlap guard until every job settles, even if a provider fails early.
    void Promise.allSettled(jobs)
      .then(() => Promise.all(jobs))
      .then(([sub, commerce, expenses, backups, budget]) => {
        const total =
          sub.expiredTrials +
          sub.trialReminders +
          sub.renewalReminders +
          sub.graceSuspensions +
          commerce.reservationsExpired +
          commerce.heldSalesExpired +
          commerce.expiryNotifications +
          expenses.expensesGenerated +
          backups.backupsStarted +
          backups.expiredDeleted;
        if (total > 0) {
          console.info("Scheduled sweeps:", { ...sub, ...commerce, expenses, backups, budget });
        }
      })
      .catch((err) => console.error("Scheduled sweeps failed:", err))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  lossPreventionTimer = setInterval(() => {
    if (lossPreventionRunning) return;
    lossPreventionRunning = true;
    void runLossPreventionSweep()
      .catch((err) => console.error("Scheduled loss prevention sweep failed:", err))
      .finally(() => {
        lossPreventionRunning = false;
      });
  }, env.lossPreventionIntervalSeconds * 1000);
  // Boot catch-up: templates that came due while the server was down are
  // generated immediately (idempotent — safe across restarts).
  void generateDueExpensesForAllBusinesses().catch((err) =>
    console.error("Expense template boot catch-up failed:", err),
  );
  void runSteadfastRefundReminderSweep().catch((err) =>
    console.error("Steadfast refund reminder boot catch-up failed:", err),
  );
  void runInventoryForecastSweeps().catch((err) =>
    console.error("Inventory forecast boot catch-up failed:", err),
  );
  void runPriceScheduleSweep().catch((err) =>
    console.error("Pricing schedule boot catch-up failed:", err),
  );
  console.info(`Background jobs scheduled every ${env.jobsIntervalMinutes} minute(s).`);
}

export function stopScheduler(): void {
  storeTimers.forEach((timer) => clearInterval(timer));
  storeTimers = [];
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (lossPreventionTimer) {
    clearInterval(lossPreventionTimer);
    lossPreventionTimer = null;
  }
}
