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
import { pool } from "../db/schema/index.js";
import { SweepQueue } from "./independentSweep.js";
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

// Six concurrent top-level sweeps at the default ten-connection pool, fewer
// on smaller installations. Some sweeps use multiple connections, so this is
// a limit on launched tasks, not a reservation of database connections.
const max = pool.options.max;
const deadlines = new SweepQueue(max >= 5 ? 2 : 1);
const sync = new SweepQueue(max >= 7 ? 2 : 1);
const maintenance = new SweepQueue(max >= 9 ? 2 : 1);
const timers: NodeJS.Timeout[] = [];
const periodicMs = env.jobsIntervalMinutes * 60_000;

export function schedulerStats() {
  return {
    enabled: timers.length > 0,
    deadlines: deadlines.stats(),
    sync: sync.stats(),
    maintenance: maintenance.stats(),
  };
}

// Retain the original sweep counters without waiting for unrelated jobs.
function counted<T extends object>(name: string, job: () => Promise<T>) {
  return async () => {
    const counts = await job();
    if (Object.values(counts).some(value => typeof value === "number" && value > 0)) {
      console.info("Scheduled sweeps:", { name, counts });
    }
  };
}

// Boot catch-up and periodic ticks share the same registration. Keep these
// callbacks across restarts so an unfinished sweep cannot run twice.
const schedules: { ms: number; run: () => Promise<void>; catchUp: boolean }[] = [];
function schedule(queue: SweepQueue, ms: number, name: string, job: () => Promise<unknown>, catchUp = false) {
  schedules.push({ ms, run: queue.register(name, job), catchUp });
}

// Deadline jobs do not wait behind slow external providers. Expiry also runs
// in the ordinary commerce sweep as a fallback, protected by SKIP LOCKED.
schedule(deadlines, 60_000, "hosted deadlines", () => sweepExpiredReservations(new Date(), true), true);
schedule(deadlines, 60_000, "pickup deadlines", () => sweepExpiredPickups(new Date()), true);
schedule(deadlines, 60_000, "channel holds", () => sweepExpiredReservations(new Date()), true);
schedule(deadlines, env.lossPreventionIntervalSeconds * 1000, "loss prevention", () => runLossPreventionSweep());

schedule(sync, 15_000, "outgoing events", () => processWebhookDeliveries(), true);
schedule(sync, 15_000, "WooCommerce exports", () => runIntegrationSweeps(), true);
schedule(sync, 15_000, "WooCommerce order recovery", () => processSyncJobs(new Date(), "orders"), true);
schedule(sync, 60_000, "store notices", sendStorefrontNotices, true);
schedule(sync, 60_000, "webhook monitoring", monitorWebhooks, true);
schedule(sync, 60_000, "nightly reconciliation", async () => {
  await scheduleNightly();
  await processSyncJobs(new Date(), "nightly");
}, true);
schedule(sync, 300_000, "store alerts", () => storeAlerts(), true);

function periodic(name: string, job: () => Promise<unknown>, catchUp = false) {
  schedule(maintenance, periodicMs, name, job, catchUp);
}
periodic("subscriptions", counted("subscriptions", runSubscriptionSweeps));
periodic("commerce", counted("commerce", runCommerceSweeps));
periodic("expense templates", counted("expense templates", generateDueExpensesForAllBusinesses), true);
periodic("pricing schedules", () => runPriceScheduleSweep(), true);
periodic("refund reminders", () => runSteadfastRefundReminderSweep(), true);
periodic("inventory forecasts", () => runInventoryForecastSweeps(), true);
periodic("backups", counted("backups", runBackupSweeps));
periodic("budget alerts", counted("budget alerts", runBudgetAlertSweeps));
periodic("asset depreciation", () => runAssetDepreciationSweeps());
periodic("loyalty expiry", () => runLoyaltyExpirySweep(null));
periodic("store credit expiry", () => runStoreCreditExpirySweep(null));
periodic("quotation expiry", () => runQuotationExpirySweep());
periodic("due reminders", () => runDueReminderSweep());
periodic("communications", () => runCommsRetrySweep());
periodic("campaigns", () => runCampaignDispatch());
periodic("stale demand", () => runDemandStaleSweep());
periodic("inventory health", () => runInventoryHealthSweeps());
periodic("transfer drafts", () => runTransferDraftSweeps());
periodic("transfer reservations", () => expireTransferReservations());
periodic("refund payouts", () => runRefundPayoutSweep());
periodic("supplier risk", () => runSupplierRiskSweep());
periodic("supplier quotations", () => runSupplierQuotationExpiryAlerts());
periodic("cash risk", () => runCashRiskSweep());
periodic("commission alerts", () => runCommissionAlertSweep());
periodic("assistant briefings", () => runAssistantBriefings());
periodic("media cleanup", () => sweepMedia());
if (env.aiAssistantMockEnabled) periodic("draft previews", () => expireDraftPreviews());
schedule(maintenance, 3_600_000, "webhook retention", webhookRetention, true);
schedule(maintenance, 300_000, "store conversions", conversions, true);
schedule(maintenance, 300_000, "store retention", retention, true);

export function startScheduler(): void {
  if (!env.jobsEnabled) {
    console.info("Background jobs disabled (JOBS_ENABLED=false).");
    return;
  }
  if (timers.length) return;
  for (const { ms, run, catchUp } of schedules) {
    timers.push(setInterval(run, ms));
    if (catchUp) void run();
  }
  console.info(`Background jobs scheduled every ${env.jobsIntervalMinutes} minute(s).`);
}

export function stopScheduler(): void {
  for (const timer of timers.splice(0)) clearInterval(timer);
  for (const queue of [deadlines, sync, maintenance]) queue.cancelQueued();
}
