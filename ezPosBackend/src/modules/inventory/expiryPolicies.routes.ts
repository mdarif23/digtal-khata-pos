import { and, eq, isNull } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { businesses } from "../../db/schema/businesses.js";
import { categories } from "../../db/schema/categories.js";
import { db } from "../../db/schema/index.js";
import { inventoryExpiryPolicies as policies } from "../../db/schema/inventoryExpiryPolicies.js";
import { products } from "../../db/schema/products.js";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { requirePermission } from "../../middleware/permissions.js";
import { recordAuditInTx } from "../../services/audit.js";
import { NotFoundError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";

const scopeSchema = z.object({
  categoryId: z.coerce.number().int().positive().optional(),
  productId: z.coerce.number().int().positive().optional(),
}).refine((scope) => scope.categoryId === undefined || scope.productId === undefined);
const policySchema = z.strictObject({
  requireExpiry: z.boolean().nullable(),
  minReceiveDays: z.number().int().min(0).max(3650).nullable(),
  minSaleDays: z.number().int().min(0).max(3650).nullable(),
  requireExactBatch: z.boolean().nullable().optional(),
});
const selection = {
  id: policies.id,
  requireExpiry: policies.requireExpiry,
  minReceiveDays: policies.minReceiveDays,
  minSaleDays: policies.minSaleDays,
  requireExactBatch: policies.requireExactBatch,
};
const base = "/api/inventory/expiry-policy";
const router = Router();
const access = [requireAuth, requireBusinessContext(), requirePermission("settings.edit")] as const;

function policyScope(businessId: number, scope: z.infer<typeof scopeSchema>) {
  return and(
    eq(policies.businessId, businessId),
    scope.categoryId === undefined ? isNull(policies.categoryId) : eq(policies.categoryId, scope.categoryId),
    scope.productId === undefined ? isNull(policies.productId) : eq(policies.productId, scope.productId),
  );
}

router.get(base, ...access, async (req, res) => {
  const scope = scopeSchema.safeParse(req.query);
  if (!scope.success) {
    res.status(400).json({ message: "Choose a business, category, or product scope." });
    return;
  }
  try {
    const [policy] = await db.select(selection).from(policies).where(policyScope(getBusinessId(req), scope.data));
    res.json({ success: true, data: policy ?? null });
  } catch (error) {
    sendSafeError(res, error, "Unable to load the expiry policy.");
  }
});

router.put(base, ...access, requireFullAccess, async (req, res) => {
  const scope = scopeSchema.safeParse(req.query);
  const values = policySchema.safeParse(req.body);
  if (!scope.success || !values.success) {
    res.status(400).json({ message: "Provide a valid scope and all three expiry policy fields." });
    return;
  }
  const businessId = getBusinessId(req);
  try {
    const policy = await db.transaction(async (tx) => {
      const { categoryId, productId } = scope.data;
      // Serialize writes for this business, including insertion of a previously unset scope.
      await tx.select({ id: businesses.id }).from(businesses).where(eq(businesses.id, businessId)).for("no key update");
      if (categoryId !== undefined) {
        const [category] = await tx.select({ id: categories.id }).from(categories)
          .where(and(eq(categories.id, categoryId), eq(categories.businessId, businessId))).for("key share");
        if (!category) throw new NotFoundError("Category not found.");
      }
      if (productId !== undefined) {
        const [product] = await tx.select({ id: products.id }).from(products)
          .where(and(eq(products.id, productId), eq(products.businessId, businessId))).for("key share");
        if (!product) throw new NotFoundError("Product not found.");
      }
      const [previous] = await tx.select(selection).from(policies).where(policyScope(businessId, scope.data));
      if (previous && previous.requireExpiry === values.data.requireExpiry &&
          previous.minReceiveDays === values.data.minReceiveDays && previous.minSaleDays === values.data.minSaleDays &&
          (values.data.requireExactBatch === undefined || previous.requireExactBatch === values.data.requireExactBatch)) {
        return previous;
      }
      const [updated] = previous
        ? await tx.update(policies).set(values.data)
          .where(and(eq(policies.businessId, businessId), eq(policies.id, previous.id))).returning(selection)
        : await tx.insert(policies).values({
          businessId, categoryId: categoryId ?? null, productId: productId ?? null, ...values.data,
        }).returning(selection);
      if (!updated) throw new Error("Expiry policy write returned no row.");
      await recordAuditInTx(tx, {
        businessId, actorUserId: req.user!.id, action: "inventory.expiry_policy_updated",
        entityType: "inventory_expiry_policy", entityId: updated.id, metadata: { categoryId, productId },
        beforeState: previous ?? null, afterState: updated,
      });
      return updated;
    });
    res.json({ success: true, data: policy });
  } catch (error) {
    sendSafeError(res, error, "Unable to update the expiry policy.");
  }
});

export default router;
