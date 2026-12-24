import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/schema/index.js";
import { brands } from "../../db/schema/brands.js";
import { categories } from "../../db/schema/categories.js";
import { customers } from "../../db/schema/customers.js";
import { locations } from "../../db/schema/locations.js";
import { customerGroups } from "../../db/schema/pricing.js";
import { priceLists, priceListRules, priceListAssignments } from "../../db/schema/priceLists.js";
import { products } from "../../db/schema/products.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { recordAuditInTx } from "../../services/audit.js";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from "../../utils/handleError.js";
import { categoryChainFrom } from "./pricing.resolution.js";
import { resolveVariantCost } from "./pricing.costProvider.js";
import { getPricingSettingsView } from "./pricing.service.js";
import { assignmentRank, calculateListUnitPrice, quantitiesByVariant, selectListRule,
  type ListAssignment, type ListRule, type PriceListChannel } from "./priceLists.resolver.js";

const id = z.number().int().positive().max(2_147_483_647);
const managedBySchedule = sql`EXISTS (SELECT 1 FROM price_schedules s WHERE s.generated_list_id = ${priceLists.id})`;
const quantity = z.number().min(0).max(999_999_999).multipleOf(0.001);
const assignment = z.object({
  customerId: id.nullable().default(null),
  groupId: id.nullable().default(null),
  locationId: id.nullable().default(null),
  channel: z.enum(["pos", "custom_storefront", "woocommerce"]).nullable().default(null),
}).refine((a) => a.customerId == null || a.groupId == null, "Choose a customer or a customer group.");
const rule = z.object({
  variantId: id.nullable().default(null),
  productId: id.nullable().default(null),
  categoryId: id.nullable().default(null),
  brandId: id.nullable().default(null),
  minQuantity: quantity.default(0),
  maxQuantity: quantity.nullable().default(null),
  method: z.enum(["fixed", "amount", "percentage", "markup", "margin"]),
  value: z.number().min(-9_999_999_999.99).max(9_999_999_999.99).multipleOf(0.001),
}).refine((r) => [r.variantId, r.productId, r.categoryId, r.brandId].filter((v) => v != null).length <= 1,
  "Choose at most one product scope.")
  .refine((r) => r.maxQuantity == null || r.minQuantity <= r.maxQuantity, "Maximum quantity is below minimum quantity.")
  .refine((r) => {
    if (r.method === "fixed" || r.method === "amount") {
      return (r.method === "amount" || r.value >= 0) && Math.round(r.value * 100) / 100 === r.value;
    }
    if (r.method === "percentage") return r.value >= -100 && r.value <= 1000;
    return r.value >= 0 && r.value <= 1000 && (r.method !== "margin" || r.value < 100);
  }, "Enter a valid price or adjustment for the selected method.");

export const priceListInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.enum(["retail", "wholesale"]),
  priority: z.number().int().min(-10_000).max(10_000).default(0),
  isActive: z.boolean().default(true),
  revision: id.optional(),
  assignments: z.array(assignment).min(1).max(200),
  rules: z.array(rule).min(1).max(500),
}).refine((input) => input.kind === "retail" || input.assignments.every((a) =>
  a.customerId != null || a.groupId != null || a.locationId != null || a.channel != null),
  { path: ["assignments"], message: "Wholesale lists require an explicit audience, location, or channel." })
  .refine((input) => new Set(input.rules.map((r) =>
    [r.variantId, r.productId, r.categoryId, r.brandId, r.minQuantity, r.maxQuantity].join(":"),
  )).size === input.rules.length, { path: ["rules"], message: "A scope and quantity range can only have one price." });

export async function listPriceLists(businessId: number) {
  const [lists, rules, assignments] = await Promise.all([
    db.select().from(priceLists).where(and(eq(priceLists.businessId, businessId), sql`NOT ${managedBySchedule}`)).orderBy(asc(priceLists.name), asc(priceLists.id)),
    db.select().from(priceListRules).where(eq(priceListRules.businessId, businessId)).orderBy(asc(priceListRules.id)),
    db.select().from(priceListAssignments).where(eq(priceListAssignments.businessId, businessId)).orderBy(asc(priceListAssignments.id)),
  ]);
  return lists.map((list) => ({
    ...list,
    rules: rules.filter((r) => r.listId === list.id),
    assignments: assignments.filter((a) => a.listId === list.id),
  }));
}

export async function savePriceList(
  businessId: number,
  actorUserId: number,
  input: z.output<typeof priceListInputSchema>,
  listId: number | undefined,
  allowedLocations: ReadonlySet<number>,
) {
  try {
    return await db.transaction(async (tx) => {
      const currentAssignments = listId == null ? [] : await tx.select({ locationId: priceListAssignments.locationId })
        .from(priceListAssignments)
        .where(and(eq(priceListAssignments.businessId, businessId), eq(priceListAssignments.listId, listId)));
      if ([...currentAssignments, ...input.assignments].some(({ locationId }) => locationId != null && !allowedLocations.has(locationId))) {
        throw new ForbiddenError("You do not have access to a location assigned to this list.");
      }
      const values = { name: input.name, kind: input.kind, priority: input.priority, isActive: input.isActive };
      const [saved] = listId == null
        ? await tx.insert(priceLists).values({ ...values, businessId }).returning()
        : await tx.update(priceLists)
          .set({ ...values, updatedAt: new Date(), revision: sql`${priceLists.revision} + 1` })
          .where(and(eq(priceLists.businessId, businessId), eq(priceLists.id, listId), eq(priceLists.revision, input.revision ?? 0),
            sql`NOT ${managedBySchedule}`))
          .returning();
      if (!saved) {
        const [existing] = await tx.select({ id: priceLists.id }).from(priceLists)
          .where(and(eq(priceLists.businessId, businessId), eq(priceLists.id, listId!)));
        if (!existing) throw new NotFoundError("Price list not found.");
        throw new ConflictError("This price list was changed. Reload it before saving.");
      }
      if (listId != null) {
        await tx.delete(priceListRules).where(and(eq(priceListRules.businessId, businessId), eq(priceListRules.listId, saved.id)));
        await tx.delete(priceListAssignments).where(and(eq(priceListAssignments.businessId, businessId), eq(priceListAssignments.listId, saved.id)));
      }
      const rules = await tx.insert(priceListRules).values(input.rules.map((r) => ({ ...r, businessId, listId: saved.id }))).returning();
      const assignments = await tx.insert(priceListAssignments).values(input.assignments.map((a) => ({ ...a, businessId, listId: saved.id }))).returning();
      await recordAuditInTx(tx, {
        businessId, actorUserId, action: listId == null ? "pricing.price_list.create" : "pricing.price_list.update",
        entityType: "price_list", entityId: saved.id,
        metadata: { revision: saved.revision, isActive: saved.isActive, ruleCount: rules.length, assignmentCount: assignments.length },
      });
      return { ...saved, rules, assignments };
    });
  } catch (error) {
    const failure = error as { code?: string; cause?: { code?: string } };
    if ((failure.cause?.code ?? failure.code) === "23503") {
      throw new BadRequestError("A price list assignment or product scope does not belong to this business or no longer exists.");
    }
    if ((failure.cause?.code ?? failure.code) === "23505") throw new ConflictError("A price list with that name already exists.");
    throw error;
  }
}

export async function priceListOptions(businessId: number, search: string) {
  const match = (column: typeof products.name | typeof customers.name | typeof brands.name | typeof customerGroups.name |
    typeof categories.name | typeof locations.name | typeof productVariants.sku) =>
    search ? sql`strpos(lower(${column}), lower(${search})) > 0` : undefined;
  const [product, variant, category, brand, customer, group, location] = await Promise.all([
    db.select({ id: products.id, label: products.name }).from(products).where(and(eq(products.businessId, businessId), match(products.name))).orderBy(asc(products.name)).limit(100),
    db.select({ id: productVariants.id, label: sql<string>`${products.name} || ' · ' || ${productVariants.sku}` })
      .from(productVariants).innerJoin(products, eq(products.id, productVariants.productId))
      .where(and(eq(productVariants.businessId, businessId), or(match(products.name), match(productVariants.sku))))
      .orderBy(asc(products.name), asc(productVariants.id)).limit(100),
    db.select({ id: categories.id, label: categories.name }).from(categories).where(and(eq(categories.businessId, businessId), match(categories.name))).orderBy(asc(categories.name)).limit(100),
    db.select({ id: brands.id, label: brands.name }).from(brands).where(and(eq(brands.businessId, businessId), match(brands.name))).orderBy(asc(brands.name)).limit(100),
    db.select({ id: customers.id, label: customers.name }).from(customers).where(and(eq(customers.businessId, businessId), match(customers.name))).orderBy(asc(customers.name)).limit(100),
    db.select({ id: customerGroups.id, label: customerGroups.name }).from(customerGroups).where(and(eq(customerGroups.businessId, businessId), match(customerGroups.name))).orderBy(asc(customerGroups.name)).limit(100),
    db.select({ id: locations.id, label: locations.name }).from(locations).where(and(eq(locations.businessId, businessId), match(locations.name))).orderBy(asc(locations.name)).limit(100),
  ]);
  return { product, variant, category, brand, customer, group, location };
}

type PriceListLine = { variantId: number; quantity: number; unitPrice: number };
export type PriceListSource = { listId: number; ruleId: number; name: string; revision: number; quantity: number };
type PriceContext = { businessId: number; customerId: number | null; locationId: number | null; channel: PriceListChannel };

/** Resolve each line against one list rule, preserving input order and the
 * normal base price whenever no eligible tier exists. */
export async function resolvePriceListLines(
  executor: Pick<typeof db, "select">,
  context: PriceContext,
  lines: readonly PriceListLine[],
  options: { catalog?: boolean } = {},
): Promise<({ unitPrice: number; source: PriceListSource } | null)[]> {
  if (lines.length === 0) return [];
  const { businessId, customerId, locationId, channel } = context;
  const [membership] = customerId == null ? [] : await executor.select({ groupId: customerGroups.id })
    .from(customers).innerJoin(customerGroups, and(eq(customers.customerGroupId, customerGroups.id),
      eq(customerGroups.businessId, businessId), eq(customerGroups.isActive, true)))
    .where(and(eq(customers.businessId, businessId), eq(customers.id, customerId)));
  const scope: ListAssignment = { customerId, groupId: membership?.groupId ?? null, locationId, channel };
  const rows = await executor.select({ list: priceLists, assignment: priceListAssignments, rule: priceListRules })
    .from(priceLists)
    .innerJoin(priceListAssignments, and(eq(priceListAssignments.listId, priceLists.id), eq(priceListAssignments.businessId, businessId)))
    .innerJoin(priceListRules, and(eq(priceListRules.listId, priceLists.id), eq(priceListRules.businessId, businessId)))
    .where(and(eq(priceLists.businessId, businessId), eq(priceLists.isActive, true),
      sql`(NOT ${managedBySchedule} OR EXISTS (
        SELECT 1 FROM price_schedules s WHERE s.generated_list_id = ${priceLists.id} AND s.status = 'active'
          AND s.starts_at <= statement_timestamp() AND s.ends_at > statement_timestamp()
      ))`,
      or(isNull(priceListAssignments.customerId), customerId == null ? undefined : eq(priceListAssignments.customerId, customerId)),
      or(isNull(priceListAssignments.groupId), scope.groupId == null ? undefined : eq(priceListAssignments.groupId, scope.groupId)),
      or(isNull(priceListAssignments.locationId), locationId == null ? undefined : eq(priceListAssignments.locationId, locationId)),
      or(isNull(priceListAssignments.channel), eq(priceListAssignments.channel, channel))));
  if (rows.length === 0) return lines.map(() => null);

  const lists = new Map<number, { list: typeof priceLists.$inferSelect; rank: number; rules: Map<number, ListRule> }>();
  for (const row of rows) {
    const rank = assignmentRank(row.assignment, scope);
    if (rank < 0) continue;
    const candidate = lists.get(row.list.id) ?? { list: row.list, rank, rules: new Map() };
    candidate.rank = Math.max(candidate.rank, rank);
    candidate.rules.set(row.rule.id, row.rule);
    lists.set(row.list.id, candidate);
  }
  const ordered = [...lists.values()].sort((a, b) => b.rank - a.rank || b.list.priority - a.list.priority || a.list.id - b.list.id);
  const quantities = quantitiesByVariant(lines);
  const [catalog, categoryRows] = await Promise.all([
    executor.select({ variantId: productVariants.id, productId: products.id, categoryId: products.categoryId, brandId: products.brandId })
      .from(productVariants).innerJoin(products, eq(products.id, productVariants.productId))
      .where(and(eq(productVariants.businessId, businessId), inArray(productVariants.id, [...quantities.keys()]))),
    executor.select({ id: categories.id, parentId: categories.parentId }).from(categories).where(eq(categories.businessId, businessId)),
  ]);
  const byId = new Map(catalog.map((item) => [item.variantId, item]));
  const categoryParents = new Map(categoryRows.map((category) => [category.id, category.parentId]));
  const selected = lines.map((line) => {
    const variant = byId.get(line.variantId);
    if (!variant) return null;
    const target = { ...variant, categoryIds: categoryChainFrom({ categoryParents }, variant.categoryId), quantity: quantities.get(line.variantId)! };
    for (const { list, rules } of ordered) {
      const rule = selectListRule([...rules.values()], target);
      if (rule) return { rule, list, quantity: target.quantity };
    }
    return null;
  });
  const usesCost = selected.some((s) => s && (s.rule.method === "markup" || s.rule.method === "margin"));
  const rounding = usesCost
    ? await getPricingSettingsView(businessId, executor)
    : { roundingIncrement: "none", roundingDirection: "nearest" } as const;
  const costs = new Map<number, bigint | null>();
  const result = [];
  for (const [index, line] of lines.entries()) {
    const match = selected[index];
    if (!match) {
      result.push(null);
      continue;
    }
    const { rule, list, quantity } = match;
    if ((rule.method === "markup" || rule.method === "margin") && !costs.has(line.variantId)) {
      const cost = await resolveVariantCost(executor, businessId, line.variantId, locationId);
      costs.set(line.variantId, cost.status === "available" ? cost.costMicros : null);
    }
    const unitPrice = calculateListUnitPrice(rule, line.unitPrice, costs.get(line.variantId) ?? null, rounding);
    if (unitPrice == null || unitPrice > 9_999_999_999.99) {
      if (!options.catalog) throw new BadRequestError(`The applicable price list could not price variant ${line.variantId}. Check its rule and inventory cost.`);
      result.push(null);
      continue;
    }
    result.push({ unitPrice, source: { listId: list.id, revision: list.revision, ruleId: rule.id, name: list.name, quantity } });
  }
  return result;
}
