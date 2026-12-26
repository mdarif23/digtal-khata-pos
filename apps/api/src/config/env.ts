import "dotenv/config";

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(
      `Missing required environment variable ${name}. See .env.example for setup.`,
    );
  }
  return value.trim();
}

function optionalInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(
      `Environment variable ${name} must be a positive integer, got "${raw}".`,
    );
  }
  return parsed;
}

/**
 * Server-side policy and configuration. Validated at startup so the server
 * fails fast with a clear message instead of misbehaving later.
 */
const runtime = process.env.EZPOS_RUNTIME?.trim() ||
  (process.env.EZPOS_SYNC_ENABLED?.trim() === "true" ? "store" : "cloud");
if (runtime !== "cloud" && runtime !== "store") throw new Error("EZPOS_RUNTIME must be cloud or store.");
if (runtime === "cloud" && process.env.EZPOS_SYNC_ENABLED?.trim() === "true") {
  throw new Error("Cloud runtime cannot start a store sync worker.");
}

export const env = {
  runtime,
  slowRequestMs: optionalInt("API_SLOW_REQUEST_MS", 5_000),
  diagnosticsIntervalMs: Math.max(1_000, optionalInt("API_DIAGNOSTICS_INTERVAL_MS", 60_000)),
  // Off until the additive receipt table has been reviewed and provisioned.
  operationReceipts: (() => {
    const mode = process.env.EZPOS_OPERATION_RECEIPTS?.trim() || "off";
    if (mode !== "off" && mode !== "read" && mode !== "write") {
      throw new Error("EZPOS_OPERATION_RECEIPTS must be off, read or write.");
    }
    return mode;
  })(),
  nativeConversion: process.env.EZPOS_NATIVE_CONVERSION === "true",
  receiptWebOrigin: process.env.EZPOS_RECEIPT_WEB_ORIGIN?.trim() ?? "",
  nativeReceipts: process.env.EZPOS_NATIVE_RECEIPTS === "true",
  windowsTracking: process.env.EZPOS_WINDOWS_TRACKING === "true",
  windowsCustomers: process.env.EZPOS_WINDOWS_CUSTOMERS === "true",
  androidCustomers: process.env.EZPOS_ANDROID_CUSTOMERS === "true",
  androidTracking: process.env.EZPOS_ANDROID_TRACKING === "true",
  nativeBaskets: process.env.EZPOS_NATIVE_BASKETS === "true",
  nativeDailyReports: process.env.EZPOS_NATIVE_DAILY_REPORTS === "true",
  nativeExpenses: process.env.EZPOS_NATIVE_EXPENSES === "true",
  nativeExpenseEntry: process.env.EZPOS_NATIVE_EXPENSE_ENTRY === "true",
  nativeFinance: process.env.EZPOS_NATIVE_FINANCE === "true",
  nativeCommissions: process.env.EZPOS_NATIVE_COMMISSIONS === "true",
  nativeLoyalty: process.env.EZPOS_NATIVE_LOYALTY === "true",
  nativeWarranties: process.env.EZPOS_NATIVE_WARRANTIES === "true",
  nativeFulfillment: process.env.EZPOS_NATIVE_FULFILLMENT === "true",
  nativeOrderProcess: process.env.EZPOS_NATIVE_ORDER_PROCESS === "true",
  nativeOrderPack: process.env.EZPOS_NATIVE_ORDER_PACK === "true",
  nativeOrderReady: process.env.EZPOS_NATIVE_ORDER_READY === "true",
  nativeOrderShip: process.env.EZPOS_NATIVE_ORDER_SHIP === "true",
  nativeAlerts: process.env.EZPOS_NATIVE_ALERTS === "true",
  nativeReceiving: process.env.EZPOS_NATIVE_RECEIVING === "true",
  nativePurchaseReturns: process.env.EZPOS_NATIVE_PURCHASE_RETURNS === "true",
  nativeSupplierBalances: process.env.EZPOS_NATIVE_SUPPLIER_BALANCES === "true",
  nativeCounts: process.env.EZPOS_NATIVE_COUNTS === "true",
  nativeAdjustments: process.env.EZPOS_NATIVE_ADJUSTMENTS === "true",
  nativeTransfers: process.env.EZPOS_NATIVE_TRANSFERS === "true",
  nativeAdvanced: process.env.EZPOS_NATIVE_ADVANCED === "true",
  nativeDelivery: process.env.EZPOS_NATIVE_DELIVERY === "true",
  nativePricing: process.env.EZPOS_NATIVE_PRICING === "true",
  nativeDue: process.env.EZPOS_NATIVE_DUE === "true",
  nativeCustomerPayments: process.env.EZPOS_NATIVE_CUSTOMER_PAYMENTS === "true",
  nativeCustomerHistory: process.env.EZPOS_NATIVE_CUSTOMER_HISTORY === "true",
  nativeSplit: process.env.EZPOS_NATIVE_SPLIT === "true",
  nativeCard: process.env.EZPOS_NATIVE_CARD === "true",
  nativeQr: process.env.EZPOS_NATIVE_QR === "true",
  nativeReturns: process.env.EZPOS_NATIVE_RETURNS === "true",
  nativeExchanges: process.env.EZPOS_NATIVE_EXCHANGES === "true",
  nativeVoids: process.env.EZPOS_NATIVE_VOIDS === "true",
  nativeCash: process.env.EZPOS_NATIVE_CASH === "true",
  nativeCustomers: process.env.EZPOS_NATIVE_CUSTOMERS === "true",
  nativeCollections: process.env.EZPOS_NATIVE_COLLECTIONS === "true",
  androidHandoff: process.env.EZPOS_ANDROID_HANDOFF === "true",
  androidScanner: process.env.EZPOS_ANDROID_SCANNER === "true",
  androidOffline: process.env.EZPOS_ANDROID_OFFLINE === "true",
  androidCheckout: process.env.EZPOS_ANDROID_CHECKOUT === "true",
  androidHardware: process.env.EZPOS_ANDROID_HARDWARE === "true",
  androidReads: process.env.EZPOS_ANDROID_READS === "true",
  windowsOffline: process.env.EZPOS_WINDOWS_OFFLINE === "true",
  windowsPilot: process.env.EZPOS_WINDOWS_PILOT === "true",
  nativeEnrollmentEnabled: process.env.EZPOS_NATIVE_ENROLLMENT === "true",
  enrollmentEnabled: process.env.EZPOS_ENROLLMENT_ENABLED === "true",
  databaseFingerprint: process.env.EZPOS_DATABASE_FINGERPRINT?.trim() ?? "",
  /** HS256 signing secret for access tokens. */
  jwtSecret: (() => {
    const secret = required("AUTH_JWT_SECRET");
    if (secret.length < 32) {
      throw new Error(
        "AUTH_JWT_SECRET is too short — use at least 32 characters (e.g. openssl rand -base64 48).",
      );
    }
    return secret;
  })(),
  isProduction: process.env.NODE_ENV === "production",
  aiAssistantMockEnabled: process.env.AI_ASSISTANT_MOCK_ENABLED === "1",
  /** Single source of truth for the free-trial duration (days). */
  trialDays: optionalInt("TRIAL_DAYS", 14),
  /** Slug of the plan record trials are attached to (must be seeded). */
  trialPlanSlug: process.env.TRIAL_PLAN_SLUG?.trim() || "free-trial",
  accessTokenTtlMinutes: optionalInt("ACCESS_TOKEN_TTL_MINUTES", 15),
  refreshTokenTtlDays: optionalInt("REFRESH_TOKEN_TTL_DAYS", 7),
  /**
   * Ops-tunable rate-limit ceilings (requests per 15-minute window).
   * The limiters are process-global singletons; the integration suite
   * boots every suite's app in ONE process and registers many users from
   * 127.0.0.1, so under INTEGRATION_TESTS=1 the credential ceilings open
   * up (unless set explicitly) — otherwise suite order decides which
   * tests eat a 429. Production defaults are unchanged.
   */
  authRateLimitMax: optionalInt(
    "AUTH_RATE_LIMIT_MAX",
    process.env.INTEGRATION_TESTS === "1" ? 1_000_000 : 20,
  ),
  refreshRateLimitMax: optionalInt(
    "REFRESH_RATE_LIMIT_MAX",
    process.env.INTEGRATION_TESTS === "1" ? 1_000_000 : 60,
  ),
  /**
   * Email delivery. "console" (default) logs messages instead of pretending
   * to send; "resend" posts to the Resend HTTP API; "none" discards.
   */
  emailProvider: ((): "console" | "resend" | "none" => {
    const raw = process.env.EMAIL_PROVIDER?.trim() || "console";
    if (raw !== "console" && raw !== "resend" && raw !== "none") {
      throw new Error(
        `EMAIL_PROVIDER must be "console", "resend", or "none", got "${raw}".`,
      );
    }
    return raw;
  })(),
  resendApiKey: process.env.RESEND_API_KEY?.trim() || "",
  emailFrom: process.env.EMAIL_FROM?.trim() || "",
  /** Public website origin used for links inside emails. */
  appUrl: process.env.APP_URL?.trim() || "http://localhost:3001",
  /**
   * Declarative platform-admin bootstrap: when set, the server promotes this
   * (already registered) user to platform_admin at startup if they are not
   * one yet. Leave unset after the first admin exists.
   */
  platformAdminEmail: process.env.PLATFORM_ADMIN_EMAIL?.trim().toLowerCase() || "",
  passwordResetTokenTtlHours: optionalInt("PASSWORD_RESET_TOKEN_TTL_HOURS", 2),
  /**
   * Payment gateway. "mock" issues deterministic dev/test sessions and is
   * REFUSED in production; "sslcommerz" is the real gateway.
   */
  paymentProvider: ((): "mock" | "sslcommerz" => {
    const raw = process.env.PAYMENT_PROVIDER?.trim() || "mock";
    if (raw !== "mock" && raw !== "sslcommerz") {
      throw new Error(
        `PAYMENT_PROVIDER must be "mock" or "sslcommerz", got "${raw}".`,
      );
    }
    if (raw === "mock" && process.env.NODE_ENV === "production") {
      throw new Error(
        'PAYMENT_PROVIDER=mock is not allowed in production — simulated payments must never be treated as real ones. Set PAYMENT_PROVIDER=sslcommerz.',
      );
    }
    return raw;
  })(),
  sslcommerzStoreId: process.env.SSLCOMMERZ_STORE_ID?.trim() || "",
  sslcommerzStorePassword: process.env.SSLCOMMERZ_STORE_PASSWORD?.trim() || "",
  sslcommerzSandbox: process.env.SSLCOMMERZ_SANDBOX?.trim() !== "false",
  /** Public backend origin, used as the IPN callback target. */
  backendUrl: process.env.BACKEND_URL?.trim() || "http://localhost:3000",
  /** Background sweeps (trial expiry, reminders, grace suspension). */
  jobsEnabled: process.env.JOBS_ENABLED?.trim() !== "false",
  jobsIntervalMinutes: optionalInt("JOBS_INTERVAL_MINUTES", 60),
  lossPreventionIntervalSeconds: optionalInt("LOSS_PREVENTION_INTERVAL_SECONDS", 60),
  /**
   * The store worker reads its sealed machine identity from store_runtime.
   * Existing installations keep the old profile selector for migration.
   */
  // Existing stores need an explicit cutover after reconciliation.
  eventSender: (() => {
    const value = process.env.EZPOS_EVENT_SENDER?.trim() || "auto";
    if (!["auto", "shadow", "events"].includes(value)) throw new Error("Unknown EZPOS_EVENT_SENDER.");
    return value;
  })(),
  stockRefreshPaused: process.env.EZPOS_STOCK_REFRESH_PAUSED?.trim() === "true",
  syncPaused: process.env.EZPOS_SYNC_PAUSED?.trim() === "true",
  drawerPaused: process.env.EZPOS_DRAWER_PAUSED?.trim() === "true",
  syncEnabled: runtime === "store",
  syncCloudUrl: process.env.EZPOS_SYNC_CLOUD_URL?.trim() || "",
  syncBusinessId: optionalInt("EZPOS_SYNC_BUSINESS_ID", 0),
  syncLocationId: optionalInt("EZPOS_SYNC_LOCATION_ID", 0),
  syncTerminalId: optionalInt("EZPOS_SYNC_TERMINAL_ID", 0),
  syncTerminalSecret: process.env.EZPOS_SYNC_TERMINAL_SECRET?.trim() || "",
  syncIntervalSeconds: optionalInt("EZPOS_SYNC_INTERVAL_SECONDS", 60),
  syncMaxAttempts: optionalInt("EZPOS_SYNC_MAX_ATTEMPTS", 20),
  /**
   * AES-256-GCM master key for integration credentials. Required outside
   * development; a deterministic dev fallback keeps local testing frictionless.
   */
  integrationEncryptionKey:
    process.env.INTEGRATION_ENCRYPTION_KEY?.trim() ||
    (process.env.NODE_ENV === "production"
      ? ""
      : "ezpos-local-development-integration-encryption-key"),
  /** Storefront API per-key request ceiling per minute. */
  storefrontRateLimitPerMinute: optionalInt("STOREFRONT_RATE_LIMIT_PER_MINUTE", 600),
  /**
   * Held-sale (parked cart) TTL in hours. 0 or negative disables expiry;
   * expired holds are cleaned lazily on list plus by the scheduler sweep.
   */
  heldSalesTtlHours: optionalInt("HELD_SALES_TTL_HOURS", 72),
  emailVerificationTokenTtlHours: optionalInt(
    "EMAIL_VERIFICATION_TOKEN_TTL_HOURS",
    24,
  ),
  /**
   * Browser origins allowed to call this API with credentials (the website
   * and the POS frontend in local development). Comma-separated; no wildcard
   * when credentials are involved.
   */
  corsOrigins: (
    process.env.CORS_ORIGINS?.trim() ||
    "http://localhost:3001,http://localhost:5173"
  )
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  // ---------------------------------------------------------------------------
  // Hosted storefront platform (website platform stage 1)
  // ---------------------------------------------------------------------------
  /** Base domain tenant subdomains live under (storefronts.<this>). */
  storefrontBaseDomain: (
    process.env.STOREFRONT_BASE_DOMAIN?.trim() || "ezpos.store"
  ).toLowerCase(),
  /**
   * Shared secret for internal renderer/edge endpoints
   * (/api/internal/*). Required in production; deterministic dev fallback.
   */
  internalApiToken: (() => {
    const token = process.env.STOREFRONT_RENDERER_TOKEN?.trim();
    if (token) return token;
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "Missing required environment variable STOREFRONT_RENDERER_TOKEN. Generate one with: openssl rand -base64 48",
      );
    }
    return "ezpos-local-development-internal-token";
  })(),
  /** S3-compatible object storage (MinIO locally, R2/S3 in production). */
  s3Endpoint: process.env.S3_ENDPOINT?.trim() || "http://localhost:9000",
  s3MediaBrowserEndpoint: process.env.S3_MEDIA_BROWSER_ENDPOINT?.trim() || "",
  s3EvidenceBrowserEndpoint: process.env.S3_EVIDENCE_BROWSER_ENDPOINT?.trim() || "",
  s3Region: process.env.S3_REGION?.trim() || "us-east-1",
  s3Bucket: process.env.S3_BUCKET?.trim() || "ezpos-media",
  s3AccessKeyId: process.env.S3_ACCESS_KEY_ID?.trim() || "",
  s3SecretAccessKey: process.env.S3_SECRET_ACCESS_KEY?.trim() || "",
  /** Public base URL media is served from (CDN host in production). */
  s3PublicBaseUrl:
    process.env.S3_PUBLIC_BASE_URL?.trim() ||
    `${process.env.S3_ENDPOINT?.trim() || "http://localhost:9000"}/${
      process.env.S3_BUCKET?.trim() || "ezpos-media"
    }`,
  /** Per-file upload cap in megabytes. */
  mediaMaxUploadMb: optionalInt("MEDIA_MAX_UPLOAD_MB", 10),
  // ---------------------------------------------------------------------------
  // Backup & Restore
  // ---------------------------------------------------------------------------
  /**
   * AES-256-GCM master key that wraps per-backup data keys (envelope
   * encryption). Required outside development; a deterministic dev fallback
   * keeps local testing frictionless. Never shipped inside a package.
   */
  backupEncryptionKey:
    process.env.BACKUP_ENCRYPTION_KEY?.trim() ||
    (process.env.NODE_ENV === "production"
      ? ""
      : "ezpos-local-development-backup-encryption-key"),
  /** Version tag recorded into every package so keys can rotate later. */
  backupEncryptionKeyVersion: optionalInt("BACKUP_ENCRYPTION_KEY_VERSION", 1),
  /** Upload cap for .ezbackup packages, in megabytes. */
  backupMaxUploadMb: optionalInt("BACKUP_MAX_UPLOAD_MB", 200),
  /** Default retention window (days) for scheduled backups. */
  backupRetentionDays: optionalInt("BACKUP_RETENTION_DAYS", 30),
  /** Dedicated PRIVATE bucket for backup packages (never the media bucket). */
  s3BackupBucket: process.env.S3_BACKUP_BUCKET?.trim() || "ezpos-backups",
  /** Lifetime of presigned download links, in seconds. */
  backupDownloadUrlTtlSeconds: optionalInt(
    "BACKUP_DOWNLOAD_URL_TTL_SECONDS",
    600,
  ),
} as const;
