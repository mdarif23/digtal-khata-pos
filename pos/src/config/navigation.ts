import {
  BadgePercent,
  BarChart3,
  Calculator,
  ContactRound,
  CreditCard,
  Landmark,
  LayoutDashboard,
  Megaphone,
  MessageSquare,
  Package,
  PackageCheck,
  PackageSearch,
  Settings2,
  ShieldCheck,
  Sparkles,
  Store,
  TrendingUp,
  Users,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import type { BusinessMode } from "@/auth/sessionStore";

/**
 * Sidebar/route configuration. `permission` (string) or `anyPermission`
 * (string[]) gate visibility client-side; the backend independently enforces
 * the same permission keys on every API call.
 *
 * `modes` (BusinessMode[]) additionally scopes an entry to the active
 * business's operating model — physical-only surfaces stay hidden for
 * online-only businesses and vice versa. A null/unknown business mode
 * (session not resolved, older payload) shows everything; the backend
 * remains the real gate.
 *
 * Visibility always mirrors the route guard in AppRoutes.tsx — an entry the
 * current role cannot open (403) must never be shown, and a reachable page
 * must never be hidden from the sidebar.
 */
export interface NavSubItem {
  title: string;
  url: string;
  permission?: string;
  anyPermission?: string[];
  modes?: BusinessMode[];
  matchDescendants?: boolean;
}

export function matchesNavigationUrl(url: string, pathname: string, search: string, matchDescendants = false) {
  if (matchDescendants) return pathname === url || pathname.startsWith(`${url}/`);
  return `${pathname}${search}` === url;
}

/**
 * One entry: either a direct link (url + icon, no items) or an expandable
 * group (items). All fields optional so the literal array stays assignable;
 * the sidebar narrows on `items` presence. `modes` scopes an entry to
 * operating models (undefined = visible in every mode).
 */
export interface NavItem {
  title: string;
  url?: string;
  icon?: LucideIcon;
  permission?: string;
  anyPermission?: string[];
  modes?: BusinessMode[];
  matchDescendants?: boolean;
  items?: NavSubItem[];
}

const PHYSICAL_MODES: BusinessMode[] = ["physical_only", "omnichannel"];
const ONLINE_MODES: BusinessMode[] = ["online_only", "omnichannel"];

export const navigation: NavItem[] = [
  {
    title: "Dashboard",
    url: "/dashboard",
    icon: LayoutDashboard,
    permission: "dashboard.view",
  },
  {
    title: "Business Assistant",
    url: "/ai-assistant",
    icon: Sparkles,
    permission: "ai.assistant.use",
    matchDescendants: true,
  },
  {
    title: "POS",
    url: "/",
    icon: Store,
    permission: "pos.view",
    modes: PHYSICAL_MODES,
  },
  {
    title: "Sales",
    url: "/sales",
    icon: TrendingUp,
    permission: "sales.view",
  },
  {
    title: "Cash Register",
    url: "/register",
    icon: Calculator,
    permission: "cash_register.view",
    modes: PHYSICAL_MODES,
  },
  {
    title: "Quotations",
    url: "/quotations",
    icon: BadgePercent,
    permission: "quotations.view",
  },
  {
    title: "Orders & Delivery",
    url: "/online-orders",
    icon: PackageCheck,
    permission: "orders.view",
  },
  {
    title: "Due Management",
    url: "/due-management",
    icon: CreditCard,
    anyPermission: ["customers.view_ledger", "suppliers.view_ledger"],
  },
  {
    title: "Expense",
    url: "/expense",
    icon: Wallet,
    permission: "expenses.view",
  },
  {
    title: "Messages",
    url: "/comms-settings",
    icon: MessageSquare,
    // Mirrors the /comms-settings route guard (comms.manage) — comms.view-only
    // users would hit 403, so the entry stays hidden for them.
    permission: "comms.manage",
  },
  {
    title: "Inventory Intelligence",
    icon: PackageSearch,
    permission: "reports.inventory.view",
    items: [
      { title: "Forecasts & stockout risks", url: "/inventory-intelligence", permission: "reports.inventory.view", matchDescendants: true },
      { title: "Purchase Planning", url: "/inventory-intelligence/purchase-planning", permission: "reports.inventory.view", anyPermission: ["purchases.view"], matchDescendants: true },
      { title: "Inventory Health", url: "/inventory-health", permission: "reports.inventory.view", matchDescendants: true },
    ],
  },
  {
    title: "Reports",
    icon: BarChart3,
    anyPermission: [
      "reports.sales.view",
      "reports.purchase.view",
      "reports.profit.view",
      "reports.expense.view",
      "reports.inventory.view",
      "reports.financial.view",
      "reports.online_profitability.view",
      "warranty.reports.view",
    ],
    items: [
      {
        title: "All Reports Hub",
        url: "/reports",
        anyPermission: [
          "reports.sales.view",
          "reports.purchase.view",
          "reports.profit.view",
          "reports.expense.view",
          "reports.inventory.view",
          "reports.financial.view",
          "reports.online_profitability.view",
          "warranty.reports.view",
        ],
      },
      { title: "Shift Close (Z-Report)", url: "/reports?tab=register-close", permission: "reports.sales.view", modes: PHYSICAL_MODES },
      { title: "Sales Summary", url: "/reports?tab=sales-summary", permission: "reports.sales.view" },
      { title: "Hourly & Peak Hours", url: "/reports?tab=sales-hourly", permission: "reports.sales.view" },
      { title: "Sales by Invoice", url: "/reports?tab=sales-invoices", permission: "reports.sales.view" },
      { title: "Product Sales", url: "/reports?tab=sales-products", permission: "reports.sales.view" },
      { title: "Payment Breakdown", url: "/reports?tab=sales-payments", permission: "reports.sales.view" },
      { title: "Gross Profit & Margins", url: "/reports?tab=profit", permission: "reports.profit.view" },
      { title: "Online Store Profitability", url: "/reports?tab=online-profitability", permission: "reports.online_profitability.view", modes: ONLINE_MODES },
      { title: "Customer Receivables", url: "/reports?tab=receivables", permission: "reports.financial.view" },
      { title: "Channel Performance", url: "/reports?tab=analytics-channels", permission: "reports.financial.view" },
      { title: "Customer Lifetime Value", url: "/reports?tab=analytics-clv", permission: "reports.financial.view" },
      { title: "Customer Retention", url: "/reports?tab=analytics-retention", permission: "reports.financial.view" },
      { title: "Staff Performance", url: "/reports?tab=analytics-staff", permission: "reports.financial.view" },
      { title: "Sales Forecast", url: "/reports?tab=analytics-forecast", permission: "reports.financial.view" },
      { title: "Tax / VAT Reconciliation", url: "/reports?tab=tax", permission: "reports.financial.view" },
      { title: "Stock & Valuation", url: "/reports?tab=stock", permission: "reports.inventory.view" },
      { title: "Loss & Shrinkage", url: "/reports?tab=shrinkage", permission: "reports.inventory.view" },
      { title: "Batch & Expiry", url: "/reports?tab=batch-expiry", permission: "reports.inventory.view" },
      { title: "Inventory Aging", url: "/reports?tab=inventory-aging", permission: "reports.inventory.view" },
      { title: "Dead Stock", url: "/reports?tab=dead-stock", permission: "reports.inventory.view" },
      { title: "Purchase Summary", url: "/reports?tab=purchases-summary", permission: "reports.purchase.view" },
      { title: "Supplier Payables", url: "/reports?tab=supplier-payables", permission: "reports.purchase.view" },
    ],
  },
  {
    title: "Products",
    icon: Package,
    anyPermission: ["products.view", "products.create", "products.edit", "products.manage_variants", "inventory.adjust", "inventory.transfer"],
    items: [
      { title: "All Products", url: "/product", permission: "products.view" },
      { title: "Add Product", url: "/product/addproduct", permission: "products.create" },
      { title: "Barcode Generator", url: "/barcode-generator", permission: "products.view" },
      { title: "Stock Adjustment", url: "/product/stock-adjustment", permission: "inventory.adjust" },
      { title: "Categories", url: "/categories", permission: "products.view" },
      { title: "Brands", url: "/brands", permission: "products.view" },
      { title: "Units", url: "/units", permission: "products.view" },
      { title: "Variants", url: "/variants", permission: "products.manage_variants" },
      { title: "Stock Transfers", url: "/transfers", permission: "inventory.transfer" },
      { title: "Production & BOM", url: "/production", permission: "products.view" },
      { title: "Stock Counts", url: "/stock-counts", permission: "inventory.adjust" },
    ],
  },
  {
    title: "Demand Tracker",
    icon: TrendingUp,
    url: "/demand-tracker",
    permission: "demand.view",
  },
  {
    title: "Contacts",
    icon: ContactRound,
    anyPermission: ["customers.view", "suppliers.view"],
    items: [
      { title: "Customers", url: "/customer", permission: "customers.view" },
      { title: "Suppliers", url: "/suppliers", permission: "suppliers.view" },
    ],
  },
  {
    title: "Purchases",
    icon: Package,
    anyPermission: ["purchases.view", "purchases.create"],
    items: [
      { title: "Smart Reorder Planning", url: "/procurement/reorder", permission: "purchases.view" },
      { title: "Reorder", url: "/reorder", permission: "purchases.view" },
      { title: "Product Price Monitoring", url: "/procurement/prices", permission: "purchases.view" },
      { title: "Price Check History", url: "/procurement/price-check", permission: "purchases.view" },
      { title: "Supplier Intelligence", url: "/suppliers/intelligence", permission: "purchases.view" },
      { title: "Supplier Quotations", url: "/procurement/quotation-requests", permission: "purchases.view" },
      { title: "All Purchases", url: "/purchases", permission: "purchases.create" },
      { title: "Purchases List", url: "/purchases-list", permission: "purchases.view" },
    ],
  },
  {
    title: "Pricing",
    icon: BadgePercent,
    permission: "pricing.view",
    items: [
      { title: "Product Pricing", url: "/pricing/products", permission: "pricing.view" },
      { title: "Price Lists", url: "/pricing/price-lists", permission: "pricing.view" },
      { title: "Pricing Intelligence", url: "/pricing/intelligence", permission: "pricing.view" },
      { title: "Pricing Rules", url: "/pricing/rules", permission: "pricing.view" },
      { title: "Customer Groups", url: "/pricing/customer-groups", permission: "pricing.view" },
      { title: "Promotions", url: "/pricing/promotions", permission: "promotions.view" },
      { title: "Campaigns", url: "/pricing/campaigns", permission: "promotions.view" },
      { title: "Price History", url: "/pricing/history", permission: "pricing.history.view" },
      { title: "Proposals", url: "/pricing/proposals", permission: "pricing.history.view" },
      { title: "Scheduled Prices", url: "/pricing/schedules", permission: "pricing.history.view" },
      { title: "Bulk Update", url: "/pricing/bulk", permission: "pricing.bulk_update" },
      { title: "Pricing Reports", url: "/pricing/reports", permission: "pricing.view" },
      { title: "Pricing Settings", url: "/pricing/settings", permission: "pricing.view" },
    ],
  },
  {
    title: "Marketing",
    icon: Megaphone,
    anyPermission: ["promotions.view", "pos.view"],
    items: [
      { title: "Coupons", url: "/coupons", permission: "promotions.view" },
      { title: "Gift Cards", url: "/gift-cards", permission: "pos.view", modes: PHYSICAL_MODES },
    ],
  },
  {
    title: "Finance & Growth",
    icon: Landmark,
    anyPermission: [
      "finance.overview.view",
      "finance.profit.view",
      "finance.investment.view",
      "finance.withdrawal.view",
      "finance.assets.view",
      "finance.reconcile.manage",
      "payroll.view",
      "loans.view",
    ],
    items: [
      // P3-005: mirror the route guard — /finance accepts overview OR profit view.
      { title: "Financial Overview", url: "/finance", anyPermission: ["finance.overview.view", "finance.profit.view"] },
      { title: "Growth Analytics", url: "/finance/growth", permission: "finance.profit.view" },
      { title: "Cash Position", url: "/finance/cash-position", permission: "finance.overview.view" },
      { title: "Financial Calendar", url: "/finance/calendar", permission: "finance.overview.view" },
      { title: "Cash Flow Forecast", url: "/finance/forecasts", permission: "finance.overview.view" },
      { title: "Cash Risk", url: "/finance/cash-risk", permission: "*" },
      { title: "Financial Scenarios", url: "/finance/scenarios", permission: "*" },
      { title: "Financial Planning", url: "/finance/planning", permission: "*" },
      { title: "Financial Intelligence", url: "/finance/intelligence", permission: "*" },
      { title: "Cash Flow", url: "/finance/cash-flow", permission: "finance.overview.view" },
      { title: "Balance Sheet & Net Worth", url: "/finance/balance-sheet", permission: "finance.overview.view" },
      { title: "Finance Reports", url: "/finance/reports", permission: "finance.profit.view" },
      { title: "Owner Capital", url: "/finance/owners", anyPermission: ["finance.investment.view", "finance.withdrawal.view"] },
      { title: "Profit Allocation", url: "/finance/profit-allocations", permission: "finance.profit.view" },
      { title: "Staff & Payroll", url: "/payroll", permission: "payroll.view" },
      { title: "Loans", url: "/finance/loans", permission: "loans.view" },
      { title: "Assets & Depreciation", url: "/finance/assets", permission: "finance.assets.view" },
      { title: "Journal & Periods", url: "/finance/journal", permission: "finance.journal.view" },
      { title: "Payment Review", url: "/finance/card-checkout-reviews", permission: "finance.reconcile.manage" },
      { title: "SSLCommerz Payouts", url: "/finance/sslcommerz-payouts", permission: "finance.reconcile.manage" },
      { title: "Steadfast COD Remittances", url: "/finance/steadfast-payouts", permission: "finance.reconcile.manage" },
      { title: "Steadfast COD Refund Queue", url: "/finance/steadfast-cod-refunds", permission: "finance.reconcile.manage" },
    ],
  },
  {
    title: "Staff",
    icon: Users,
    anyPermission: [
      "attendance.view",
      "pos.create_sale",
      "commission.view",
      "users.view",
      "roles.view",
    ],
    items: [
      { title: "Attendance", url: "/attendance", permission: "attendance.view" },
      { title: "My Commission", url: "/my-commission", permission: "pos.create_sale" },
      { title: "Commissions", url: "/commissions", permission: "commission.view" },
      { title: "Targets", url: "/targets", permission: "commission.view" },
      { title: "Users", url: "/users", permission: "users.view" },
      { title: "Roles & Permissions", url: "/roles", permission: "roles.view" },
    ],
  },
  {
    title: "Settings",
    icon: Settings2,
    anyPermission: [
      "settings.view",
      "locations.view",
      "taxes.view",
      "loyalty.manage",
      "backups.view",
      "receipt_settings.view",
      "pos_terminal.view",
      "cash_drawer.open",
      "cash_drawer.open_without_sale",
      "audit.view",
    ],
    items: [
      { title: "Business Operations", url: "/settings/business-operations", permission: "settings.view" },
      { title: "Locations", url: "/locations", permission: "locations.view" },
      { title: "Tax Rates", url: "/tax-rates", permission: "taxes.view" },
      { title: "Loyalty Program", url: "/loyalty-settings", permission: "loyalty.manage" },
      { title: "Backup & Restore", url: "/settings/backup", permission: "backups.view" },
      { title: "Receipt & Invoice", url: "/settings/receipt", permission: "receipt_settings.view" },
      {
        title: "Hardware & Terminals",
        url: "/settings/hardware",
        anyPermission: [
          "pos_terminal.view",
          "cash_drawer.open",
          "cash_drawer.open_without_sale",
        ],
        modes: PHYSICAL_MODES,
      },
      { title: "Audit Log", url: "/audit-logs", permission: "audit.view" },
      { title: "Loss Prevention", url: "/loss-prevention/alerts", permission: "audit.view" },
    ],
  },
  {
    title: "Warranty Management",
    icon: ShieldCheck,
    anyPermission: ["warranty.view", "warranty.supplier.view"],
    items: [
      { title: "Overview", url: "/warranty", permission: "warranty.view" },
      { title: "Warranty Registry", url: "/warranty/registry", permission: "warranty.view" },
      { title: "Warranty Claims", url: "/warranty/claims", permission: "warranty.view" },
      { title: "Supplier Warranties", url: "/warranty/supplier", permission: "warranty.supplier.view" },
      { title: "Supplier Claims", url: "/warranty/supplier-claims", permission: "warranty.supplier.view" },
    ],
  },
];
