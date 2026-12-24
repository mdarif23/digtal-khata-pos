import { and, eq } from "drizzle-orm";
import { businesses } from "../../db/schema/businesses.js";
import { categories } from "../../db/schema/categories.js";
import { db } from "../../db/schema/index.js";
import { inventoryHealthCategoryRules, inventoryHealthSettings } from "../../db/schema/inventoryHealth.js";
import { recordAuditInTx, type DbLike } from "../../services/audit.js";
import { BadRequestError, NotFoundError } from "../../utils/handleError.js";
import { defaultSettings, settingsSchema, type HealthSettings, type SettingsPatch } from "./inventoryHealth.validation.js";

const thresholds = {
  slowDays: inventoryHealthSettings.slowDays,
  atRiskDays: inventoryHealthSettings.atRiskDays,
  deadDays: inventoryHealthSettings.deadDays,
  newDays: inventoryHealthSettings.newDays,
  neverSoldDays: inventoryHealthSettings.neverSoldDays,
  lookbackDays: inventoryHealthSettings.lookbackDays,
};

type Overrides = Partial<Record<keyof HealthSettings, number | null | undefined>>;
const settingKeys = Object.keys(defaultSettings) as (keyof HealthSettings)[];

function resolvedSettings(defaults: HealthSettings, overrides: Overrides): HealthSettings {
  const settings = { ...defaults };
  for (const key of settingKeys) settings[key] = overrides[key] ?? defaults[key];
  return settings;
}

async function businessSettings(tx: DbLike, businessId: number): Promise<HealthSettings> {
  const [stored] = await tx.select(thresholds).from(inventoryHealthSettings)
    .where(eq(inventoryHealthSettings.businessId, businessId));
  return stored ?? defaultSettings;
}

export async function getHealthSettings(businessId: number) {
  return db.transaction(async (tx) => {
    const defaults = await businessSettings(tx, businessId);
    const rows = await tx.select().from(inventoryHealthCategoryRules)
      .where(eq(inventoryHealthCategoryRules.businessId, businessId))
      .orderBy(inventoryHealthCategoryRules.categoryId);
    return { defaults, categoryRules: rows.map(({ businessId: _businessId, ...rule }) => rule) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function changeHealthSettings(
  businessId: number,
  actorUserId: number,
  categoryId: number | undefined,
  patch: SettingsPatch | null,
) {
  return db.transaction(async (tx) => {
    // Serialize read/merge/write, including the first insert and a category reset.
    await tx.select({ id: businesses.id }).from(businesses)
      .where(eq(businesses.id, businessId)).for("no key update");

    const defaults = await businessSettings(tx, businessId);
    const categoryScope = categoryId === undefined ? undefined : and(
      eq(inventoryHealthCategoryRules.businessId, businessId),
      eq(inventoryHealthCategoryRules.categoryId, categoryId),
    );
    let override: Overrides = {};
    if (categoryId !== undefined) {
      const [category] = await tx.select({ id: categories.id }).from(categories)
        .where(and(eq(categories.businessId, businessId), eq(categories.id, categoryId)));
      if (!category) throw new NotFoundError("Category not found.");
      const [row] = await tx.select().from(inventoryHealthCategoryRules).where(categoryScope);
      if (row) {
        const { businessId: _businessId, categoryId: _categoryId, updatedAt: _updatedAt, ...rule } = row;
        override = rule;
      }
    }

    const before = resolvedSettings(defaults, override);
    const overrides = { ...override, ...patch };
    const parsed = settingsSchema.safeParse(resolvedSettings(defaults, overrides));
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? "Invalid settings.");
    const after = parsed.data;
    const updatedAt = new Date();
    if (categoryId === undefined) {
      const categoryRules = await tx.select().from(inventoryHealthCategoryRules)
        .where(eq(inventoryHealthCategoryRules.businessId, businessId));
      const conflict = categoryRules.find((rule) => !settingsSchema.safeParse(resolvedSettings(after, rule)).success);
      if (conflict) {
        throw new BadRequestError(`These defaults conflict with Inventory Health rules for category ${conflict.categoryId}.`);
      }
      await tx.insert(inventoryHealthSettings).values({ businessId, ...after, updatedAt })
        .onConflictDoUpdate({ target: inventoryHealthSettings.businessId, set: { ...after, updatedAt } });
    } else if (patch === null) {
      await tx.delete(inventoryHealthCategoryRules).where(categoryScope);
    } else {
      await tx.insert(inventoryHealthCategoryRules).values({ businessId, categoryId, ...overrides, updatedAt })
        .onConflictDoUpdate({
          target: [inventoryHealthCategoryRules.businessId, inventoryHealthCategoryRules.categoryId],
          set: { ...overrides, updatedAt },
        });
    }
    await recordAuditInTx(tx, {
      businessId, actorUserId, action: "inventory_health.settings_updated",
      entityType: "inventory_health_settings", entityId: categoryId ?? businessId,
      metadata: { categoryId: categoryId ?? null, reset: patch === null },
      beforeState: { ...before }, afterState: { ...(patch === null ? defaults : after) },
    });
    return { categoryId: categoryId ?? null, settings: patch === null ? defaults : after };
  });
}
