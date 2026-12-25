import mediaRouter from "./modules/productImages/media.routes.js";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import cors from "cors";
import { runAuditRequest } from "./services/audit.js";
import { bridgeDownloads } from "./distribution.js";
import productRouter from "./modules/products/products.routes.js";
import aiAssistantRouter from "./modules/aiAssistant/aiAssistant.routes.js";
import salesRouter from "./modules/sales/sales.routes.js";
import saleIntentsRouter from "./modules/sales/saleIntents.routes.js";
import taxRatesRouter from "./modules/taxRates/taxRates.routes.js";
import heldSalesRouter from "./modules/heldSales/heldSales.routes.js";
import realtimeRouter from "./modules/realtime/realtime.routes.js";
import stockCountRouter from "./modules/stockCount/stockCount.routes.js";
import reorderRouter from "./modules/reorder/reorder.routes.js";
import loyaltyRouter from "./modules/loyalty/loyalty.routes.js";
import giftCardsRouter from "./modules/giftCards/giftCards.routes.js";
import promotionsRouter from "./modules/promotions/promotions.routes.js";
import attendanceRouter from "./modules/attendance/attendance.routes.js";
import notificationsRouter from "./modules/notifications/notifications.routes.js";
import hardwareRouter from "./modules/hardware/hardware.routes.js";
import terminalsRouter from "./modules/hardware/terminals.routes.js";
import bridgeRouter from "./modules/hardware/bridge.routes.js";
import customerIntelligenceRouter from "./modules/customerIntelligence/customerIntelligence.routes.js";
import customersRouter from "./modules/customers/customers.routes.js";
import expenseRouter from "./modules/expenses/expenses.routes.js";
import landedCostRouter from "./modules/landed-cost/landed-cost.routes.js";
import productImportRouter from "./modules/productImport/productImport.routes.js";
import productImagesRouter from "./modules/productImages/productImages.routes.js";
import purchasesRouter from "./modules/purchases/purchases.routes.js";
import purchasesReturnRouter from "./modules/purchaseReturn/purchaseReturn.routes.js";
import purchaseCommsRouter from "./modules/purchaseComms/purchaseComms.routes.js";
import procurementRouter from "./modules/procurement/procurement.routes.js";
import supplierCatalogRouter from "./modules/procurement/supplierCatalog.routes.js";
import supplierPerformanceRouter from "./modules/procurement/supplierPerformance.routes.js";
import supplierQualityRouter from "./modules/procurement/supplierQuality.routes.js";
import supplierQuotationRouter from "./modules/procurement/supplierQuotation.routes.js";
import procurementIntelligenceRouter from "./modules/procurement/procurementIntelligence.routes.js";
import supplierRiskRouter from "./modules/procurement/supplierRisk.routes.js";
import deliveryCommitmentRouter from "./modules/purchases/deliveryCommitment.routes.js";
import addProductRouter from "./modules/addProduct/product.routes.js";
import uomRouter from "./modules/uom/uom.routes.js";
import contactRouter from "./modules/contact/contact.routes.js";
import dueManagementRouter from "./modules/dueManagement/dueManagement.routes.js";
import documentSettingsRouter from "./modules/documentSettings/documentSettings.routes.js";
import reportsRouter from "./modules/reports/reports.routes.js";
import inventoryHealthRouter from "./modules/inventoryHealth/inventoryHealth.routes.js";
import expiryPoliciesRouter from "./modules/inventory/expiryPolicies.routes.js";
import batchQualityRouter from "./modules/inventory/batchQuality.routes.js";
import demandAnalyticsRouter from "./modules/demandAnalytics/demandAnalytics.routes.js";
import purchasePlanningRouter from "./modules/purchasePlanning/purchasePlanning.routes.js";
import subscriptionPlansRouter from "./modules/subscriptionPlans/subscriptionPlans.routes.js";
import authRouter from "./modules/auth/auth.routes.js";
import businessesRouter from "./modules/businesses/businesses.routes.js";
import rolesRouter from "./modules/roles/roles.routes.js";
import usersRouter from "./modules/users/users.routes.js";
import locationsRouter from "./modules/locations/locations.routes.js";
import stockTransfersRouter from "./modules/stockTransfers/stockTransfers.routes.js";
import cashRegistersRouter from "./modules/cashRegisters/cashRegisters.routes.js";
import posSettingsRouter from "./modules/posSettings/posSettings.routes.js";
import syncRouter from "./modules/sync/sync.routes.js";
import syncStatusRouter from "./sync/syncStatus.routes.js";
import offlineRouter from "./modules/offline/offline.routes.js";
import barcodesRouter from "./modules/barcodes/barcodes.routes.js";
import backupsRouter from "./modules/backups/backups.routes.js";
import warrantyRouter from "./modules/warranty/warranty.routes.js";
import demandRouter from "./modules/demandTracker/demand.routes.js";
import supportRouter from "./modules/support/support.routes.js";
import supportPortalRouter from "./modules/support/supportPortal.routes.js";
import subscriptionsPortalRouter from "./modules/subscriptions/subscriptions.routes.js";
import paymentsRouter from "./modules/payments/payments.routes.js";
import saasAdminRouter from "./modules/saasAdmin/saasAdmin.routes.js";
import storefrontRouter from "./modules/storefront/storefront.routes.js";
import integrationsRouter from "./modules/integrations/integrations.routes.js";
import webhooksRouter from "./modules/webhooks/webhookEndpoints.routes.js";
import ordersAdminRouter from "./modules/commerce/ordersAdmin.routes.js";
import storefrontsRouter from "./modules/storefronts/storefronts.routes.js";
import internalRouter from "./modules/internal/internal.routes.js";
import financeRouter from "./modules/finance/finance.routes.js";
import financialLossRouter from "./modules/finance/financialLoss.routes.js";
import managerApprovalRouter from "./modules/managerApproval/managerApproval.routes.js";
import auditLogRouter from "./modules/auditLog/auditLog.routes.js";
import dataImportRouter from "./modules/dataImport/contactImport.routes.js";
import exportsRouter from "./modules/exports/exports.routes.js";
import quotationsRouter from "./modules/quotations/quotations.routes.js";
import commsRouter from "./modules/comms/comms.routes.js";
import speedKeysRouter from "./modules/speedKeys/speedKeys.routes.js";
import cfdRouter from "./modules/cfd/cfd.routes.js";
import receiptShareRouter from "./modules/receiptShare/receiptShare.routes.js";
import receiptSharePublicRouter from "./modules/receiptShare/receiptSharePublic.routes.js";
import bomRouter from "./modules/bom/bom.routes.js";
import commissionRouter from "./modules/commission/commission.routes.js";
import pricingRouter from "./modules/pricing/pricing.routes.js";
import customerGroupsRouter from "./modules/customerGroups/customerGroups.routes.js";
import promotionsApiRouter from "./modules/pricing/promotions.routes.js";
import campaignsRouter from "./modules/pricing/campaigns.routes.js";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "./utils/handleError.js";
import { env } from "./config/env.js";
import { databasePoolStats, pool, isDatabaseUnavailable } from "./db/schema/index.js";
import { createApiDiagnostics, noteApiFailure, readinessProbe } from "./services/apiDiagnostics.js";

/**
 * Builds the fully-wired Express app (routes + error handling) without
 * binding a port, so integration tests can run it on an ephemeral port.
 */
import { storeBoundary, storeIdentity, storeReady } from "./store/runtime.js";
import deviceRouter from "./store/devices.routes.js";

export function buildApp(diagnostics = createApiDiagnostics({ pool: databasePoolStats })) {
  const app = express();
  app.use(diagnostics.middleware);
  // middleware
  // Preflight carries no Bearer key. The actual GET may expose catalog data
  // only after the publishable key has passed its origin and scope checks.
  app.options(/^[/]api[/]v[12][/]storefront[/](products([/][0-9]+)?|categories|brands|inventory)[/]?$/,
    cors({origin:true,methods:["GET"],allowedHeaders:["Authorization","Content-Type"],credentials:false,maxAge:600}));
  // Browser clients (website, POS frontend) are allow-listed via CORS_ORIGINS
  // and may send credentials (the HttpOnly refresh cookie). No wildcard.
  app.use(
    cors({
      origin: env.corsOrigins,
      exposedHeaders: ["Retry-After", "X-Ezpos-Runtime", "X-Request-Id"],
      credentials: true,
    }),
  );
  app.use("/api/integrations/woocommerce/webhook",express.text({type:"application/x-www-form-urlencoded",limit:"2kb",verify(req,_res,buf){
 (req as Request & {__rawBody?:string}).__rawBody=buf.toString("utf8");
 }}));
  app.use(
    express.json({
      // WooCommerce webhooks sign the EXACT bytes they send — capture the
      // raw body (only for that path) before JSON parsing consumes it.
      verify: (req: Request & { originalUrl?: string }, _res, buf) => {
        if (
          req.originalUrl?.startsWith(
            "/api/integrations/woocommerce/webhook/",
          )
        ) {
          (req as Request & { __rawBody?: string }).__rawBody =
            buf.toString("utf8");
        }
        // Comms delivery webhooks also verify HMACs over the EXACT bytes.
        if (req.originalUrl?.startsWith("/api/comms/webhook/")) {
          (req as Request & { __rawBody?: string }).__rawBody =
            buf.toString("utf8");
        }
      },
    }),
  );
  // Gateway IPNs (SSLCommerz) post form-urlencoded payloads.
  app.use(express.urlencoded({ extended: false }));
  app.get("/api/store/profile", (_req, res) => {
    res.set("Cache-Control", "no-store").json({ profile: env.runtime, windowsPilot: env.windowsPilot,
      ...(env.syncEnabled && { ready: storeReady(), businessId: storeIdentity()?.businessId, locationId: storeIdentity()?.locationId }) });
  });
  app.use(storeBoundary);

  app.use((req, res, next) => runAuditRequest(
    () => req.membership && req.user
      ? { businessId: req.membership.businessId, membershipId: req.membership.membershipId, userId: req.user.id, roleName: req.membership.roleName }
      : null,
    next,
    res.get("X-Request-Id"),
  ));

  // Baseline security headers (kept dependency-free; a CSP belongs to the
  // frontends, which serve the HTML).
  app.use((req: Request, res: Response, next: NextFunction) => {
    void req;
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
  });

  // Keep process liveness independent from database readiness.
  app.get("/livez", (_req, res) => res.set("Cache-Control", "no-store").json({ status: "ok" }));
  // The pg client deadline also releases a half-open socket if the server
  // never replies. Limit it to this read-only probe, never ordinary writes.
  const readinessQuery = { text: "SELECT 1", query_timeout: 1_800 };
  const ready = readinessProbe(() => pool.query(readinessQuery));
  app.get("/healthz", async (_req: Request, res: Response) => {
    const ok = await ready();
    res.set("Cache-Control", "no-store").status(ok ? 200 : 503).json({ status: ok ? "ok" : "unhealthy" });
  });

  // The bridge installer must be available before the first sign-in.
  app.use("/downloads", bridgeDownloads(import.meta.url));

  app.use("/", deviceRouter);
  if (env.syncEnabled) {
    app.use("/", authRouter, locationsRouter, productRouter, uomRouter, salesRouter,
      heldSalesRouter, realtimeRouter, hardwareRouter, terminalsRouter, bridgeRouter,
      customersRouter, cashRegistersRouter, posSettingsRouter, syncStatusRouter, offlineRouter,
      taxRatesRouter, documentSettingsRouter, speedKeysRouter, barcodesRouter);
  } else {
  app.use("/", productRouter);
  app.use("/", uomRouter);
  app.use("/", salesRouter);
  // Payment-intent IPN is public and must match before generic sale routes.
  app.use("/", saleIntentsRouter);
  app.use("/", taxRatesRouter);
  app.use("/", heldSalesRouter);
  app.use("/", realtimeRouter);
  app.use("/", stockCountRouter);
  app.use("/", reorderRouter);
  app.use("/", loyaltyRouter);
  app.use("/", giftCardsRouter);
  app.use("/", promotionsRouter);
  app.use("/", attendanceRouter);
  app.use("/", notificationsRouter);
  app.use("/", hardwareRouter);
  app.use("/", terminalsRouter);
  app.use("/", bridgeRouter);
  app.use("/", customersRouter);
  app.use("/", customerIntelligenceRouter);
  app.use("/", expenseRouter);
  app.use("/", landedCostRouter);
  app.use("/", productImportRouter);
  app.use("/", mediaRouter,productImagesRouter);
  app.use("/", purchasesRouter);
  app.use("/", purchasesReturnRouter);
  app.use("/", purchaseCommsRouter);
  app.use("/", procurementRouter);
  app.use("/", supplierQuotationRouter);
  app.use("/", procurementIntelligenceRouter);
  app.use("/", supplierCatalogRouter);
  app.use("/", supplierPerformanceRouter);
  app.use("/", supplierQualityRouter);
  app.use("/", supplierRiskRouter);
  app.use("/", deliveryCommitmentRouter);
  app.use("/", addProductRouter);
  app.use("/", contactRouter);
  app.use("/", dueManagementRouter);
  app.use("/", documentSettingsRouter);
  app.use("/", reportsRouter);
  app.use("/", aiAssistantRouter);
  app.use("/", inventoryHealthRouter);
  app.use("/", expiryPoliciesRouter);
  app.use("/", batchQualityRouter);
  app.use("/", demandAnalyticsRouter);
  app.use("/", purchasePlanningRouter);
  app.use("/", subscriptionPlansRouter);
  app.use("/", authRouter);
  app.use("/", businessesRouter);
  app.use("/", rolesRouter);
  app.use("/", usersRouter);
  app.use("/", locationsRouter);
  app.use("/", stockTransfersRouter);
  app.use("/", cashRegistersRouter);
  app.use("/", posSettingsRouter);
  app.use("/", syncRouter);
  app.use("/", syncStatusRouter);
  app.use("/", offlineRouter);
  app.use("/", barcodesRouter);
  app.use("/", backupsRouter);
  app.use("/", warrantyRouter);
  app.use("/", demandRouter);
  app.use("/", supportRouter);
  app.use("/", supportPortalRouter);
  app.use("/", subscriptionsPortalRouter);
  app.use("/", paymentsRouter);
  app.use("/", saasAdminRouter);
  app.use("/", storefrontRouter);
  app.use("/", integrationsRouter);
  app.use("/", webhooksRouter);
  app.use("/", ordersAdminRouter);
  app.use("/", storefrontsRouter);
  app.use("/", internalRouter);
  app.use("/", financeRouter);
  app.use("/", financialLossRouter);
  app.use("/", managerApprovalRouter);
  app.use("/", auditLogRouter);
  app.use("/", dataImportRouter);
  app.use("/", exportsRouter);
  app.use("/", quotationsRouter);
  app.use("/", commsRouter);
  app.use("/", speedKeysRouter);
  app.use("/", cfdRouter);
  app.use("/", receiptShareRouter);
  // P3 Phase 4: the public receipt fetch — the only unauthenticated receipt
  // surface (hashed token, expiring, revocable, rate-limited).
  app.use("/", receiptSharePublicRouter);
  app.use("/", bomRouter);
  app.use("/", commissionRouter);
  app.use("/", pricingRouter);
  app.use("/", customerGroupsRouter);
  app.use("/", promotionsApiRouter);
  app.use("/", campaignsRouter);
  }

  // error handling
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (isDatabaseUnavailable(err)) {
      noteApiFailure(res, err, true);
      return res.status(503).json({ success: false, code: "DATABASE_UNAVAILABLE",
        message: "Database temporarily unavailable. Verify any pending operation before retrying." });
    }

    if (err instanceof BadRequestError) {
      return res.status(400).json({ success: false, message: err.message });
    }

    if (err instanceof NotFoundError) {
      return res.status(404).json({ success: false, message: err.message });
    }

    if (err instanceof ConflictError) {
      return res.status(409).json({ success: false, message: err.message });
    }

    if (err instanceof ForbiddenError) {
      return res.status(403).json({
        success: false,
        message: err.message,
        ...(err.code ? { code: err.code } : {}),
      });
    }

    // Malformed JSON bodies surface as SyntaxError from express.json().
    if (err instanceof SyntaxError && "body" in err) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid JSON body." });
    }

    // Bodies over the express.json limit (e.g. an oversized logo data URL)
    // surface as body-parser's PayloadTooLargeError — a client error, not
    // a server fault.
    if ((err as { type?: string }).type === "entity.too.large") {
      return res.status(413).json({
        success: false,
        message: "Request body is too large.",
      });
    }

    // Fallback for standard Errors or unknown issues. Never return err.message
    // here — it can contain SQL fragments, driver messages, or internal paths.
    // The diagnostics middleware records the failed route and request ID.
    noteApiFailure(res, err);
    return res
      .status(500)
      .json({ success: false, message: "An unexpected server error occurred." });
  });

  return app;
}
