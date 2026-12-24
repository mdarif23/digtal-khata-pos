import { and, eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { storefronts } from "../../db/schema/storefronts.js";
import { storefrontDomains } from "../../db/schema/storefrontDomains.js";
import { storefrontProductVisibility as visibility } from "../../db/schema/storefrontProductVisibility.js";
import { products } from "../../db/schema/products.js";
import { env } from "../../config/env.js";
import { BadRequestError } from "../../utils/handleError.js";
import { storefrontThemeConfigSchema } from "./themeConfig.schema.js";
import { getTheme } from "./themes.catalog.js";
import { purchasePaths, offers,scheduled } from "./sellability.js";

export async function readiness(
  store: typeof storefronts.$inferSelect,
  config = store.draftConfig,
  theme = store.themeId,
) {
  const paths = await purchasePaths(store.id);
  const [domains, published, variants] = await Promise.all([
    db.select().from(storefrontDomains).where(eq(storefrontDomains.storefrontId, store.id)),
    db
      .select({ id: products.id, name: products.name })
      .from(visibility)
      .innerJoin(products, eq(products.id, visibility.productId))
      .where(and(eq(visibility.storefrontId, store.id), eq(visibility.published, true),scheduled())),
    offers(paths),
  ]);
  const byProduct = Map.groupBy([...variants.values()], (v) => v.productId);
  const issues: { id: number; name: string; reason: string; href: string }[] = [];
  const root = "/account/online-store/" + store.id;
  let purchasable = 0,
    soldOut = 0;
  for (const row of published) {
    const options = byProduct.get(row.id) ?? [];
    if (options.some((v) => v.delivery || v.pickup)) purchasable++;
    else {
      const empty =
        options.some((v) => v.supported) &&
        options.every((v) => !v.supported || v.reason === "Sold out");
      if (empty) soldOut++;
      issues.push({
        ...row,
        reason: empty
          ? "Sold out"
          : (options.find((v) => v.supported)?.reason ??
            options[0]?.reason ??
            "Activate product and variant"),
        href: root + "/products#product-" + row.id,
      });
    }
  }
  const checks: {
    key: string;
    status: "pass" | "blocker" | "warning";
    message: string;
    href: string;
  }[] = [];
  function check(key: string, pass: boolean, message: string, section: string, optional = false) {
    checks.push({
      key,
      status: pass ? "pass" : optional ? "warning" : "blocker",
      message,
      href: root + "/" + section + (key==="payment"||key==="legacy"||key==="gateway"?"#payments":key==="fulfillment"?"#delivery":""),
    });
  }
  const host = store.subdomain + "." + env.storefrontBaseDomain;
  check(
    "host",
    /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(store.subdomain) &&
      domains.some(
        (d) =>
          d.kind === "subdomain" &&
          d.domain === host &&
          d.status === "verified" &&
          d.sslStatus === "issued",
      ),
    "Verify the hosted store URL and certificate",
    "domains",
  );
  check(
    "design",
    !!getTheme(theme) && storefrontThemeConfigSchema.safeParse(config).success,
    "Save a valid theme and design",
    "customize",
  );
  check(
    "branch",
    paths.allowed && !!paths.branch,
    "Enable online selling and an active default branch",
    "settings",
  );
  check(
    "products",
    [...variants.values()].some((v) => v.supported && v.stock > 0),
    "Publish at least one supported product with a valid price and stock",
    "products",
  );
  check("payment", !!paths.methods.length, "Enable a working payment method", "settings");
  check(
    "fulfillment",
    paths.delivery || paths.pickup,
    "Configure a valid delivery zone with payment or enable cash at pickup at a store branch",
    "settings",
  );
  check(
    "combination",
    purchasable > 0,
    "Match an in-stock product to a working checkout option",
    "products",
  );
  if (paths.gatewayDown)
    check(
      "gateway",
      false,
      "Online payment is unavailable. Check provider configuration or enable cash",
      "settings",
      true,
    );
  if (paths.legacy)
    check(
      "legacy",
      false,
      "Confirm the default cash on delivery policy in payment settings",
      "settings",
      true,
    );
  if (paths.pickupEnabled && !paths.pickup)
    check("pickup", false, "Check pickup branch and cash at pickup permission", "settings", true);
  if (issues.length) check("attention", false, "Review unavailable products", "products", true);
  return {
    ready: !checks.some((c) => c.status === "blocker"),
    checkedAt: new Date().toISOString(),
    checks,
    published: published.length,
    purchasable,
    lowStock: [...variants.values()].filter(v=>(v.delivery||v.pickup)&&v.stock>0&&v.stock<=5).map(v=>({id:v.productId,name:v.name,stock:v.stock})),
    soldOut,
    issues,
    sample: [...variants.values()].find((v) => v.delivery || v.pickup) ?? null,
    branches:paths.branches.filter(b=>['store','warehouse','central_warehouse','regional_warehouse','fulfillment_center'].includes(b.locationType)).map(({id,name,locationType})=>({id,name,locationType})),methods: paths.methods, pickupBranch:paths.branch?.locationType==="store"?paths.branch.name:null,
    zones: paths.zones.map(({ id, name, areas }) => ({ id, name, areas })),
  };
}

export async function requireReady(...args: Parameters<typeof readiness>) {
  const result = await readiness(...args);
  if (!result.ready)
    throw new BadRequestError(
      result.checks
        .filter((c) => c.status === "blocker")
        .map((c) => c.message)
        .join(". "),
    );
}
