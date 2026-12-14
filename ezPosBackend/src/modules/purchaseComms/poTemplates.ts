import { and, asc, eq } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { commTemplates } from "../../db/schema/comms.js";
import { purchaseItems } from "../../db/schema/purchaseItems.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { products } from "../../db/schema/products.js";
import { units } from "../../db/schema/units.js";
import { formatMoney } from "./docFormat.js";

/**
 * The business's default purchase order message (owner decision:
 * Bangla-first). One template per channel stored in `comm_templates`
 * under the `purchase_order` key (also editable from the Comms settings
 * page); the built-ins below are the Bangla fallbacks used when no
 * custom template is saved. Substitution mirrors the comms stack's
 * renderTemplate semantics: known {{vars}} are replaced, unknown ones
 * are left intact so a half-edited template never silently loses data.
 *
 * {{items_list}} expands to the per-line breakdown (name — qty × unit
 * price = line total, line totals are the STORED generated values) so
 * the supplier sees the essentials in-chat without opening the PDF.
 *
 * The draft endpoints resolve the message; the communication record
 * always stores the FINAL substituted text — the history shows exactly
 * what was sent.
 */

export const PO_TEMPLATE_KEY = "purchase_order";

export const PO_TEMPLATE_VARIABLES = [
  "supplier_name",
  "po_number",
  "business_name",
  "total_amount",
  "item_count",
  "expected_delivery",
  "items_list",
] as const;

export type PoTemplateChannel = "whatsapp" | "email";

export const BUILT_IN_PO_WHATSAPP_BN = `আসসালামু আলাইকুম {{supplier_name}},

আমাদের ক্রয়াদেশের বিবরণ:

ক্রয়াদেশ নম্বর: {{po_number}}
ব্যবসা: {{business_name}}
ডেলিভারি প্রত্যাশা: {{expected_delivery}}

পণ্য তালিকা:
{{items_list}}

সর্বমোট: {{total_amount}} ({{item_count}} আইটেম)

অনুগ্রহ করে পণ্যের প্রাপ্যতা ও ডেলিভারির সময় নিশ্চিত করুন।

ধন্যবাদ,
{{business_name}}`;

export const BUILT_IN_PO_EMAIL_SUBJECT_BN =
  "ক্রয়াদেশ {{po_number}} - {{business_name}}";

export const BUILT_IN_PO_EMAIL_BN = `প্রিয় {{supplier_name}},

আমাদের ক্রয়াদেশ {{po_number}} সংযুক্ত করা হলো। PDF সংযুক্ত আছে।

পণ্য তালিকা:
{{items_list}}

সর্বমোট: {{total_amount}}

অনুগ্রহ করে পণ্য, পরিমাণ ও মূল্য যাচাই করে প্রাপ্যতা এবং ডেলিভারির সময় নিশ্চিত করুন।

কোনো পণ্য অনুপলব্ধ থাকলে বা মূল্য ভিন্ন হলে অর্ডার প্রক্রিয়াকরণের পূর্বে আমাদের জানান।

ধন্যবাদ,
{{business_name}}`;

/** Same semantics as comms renderTemplate: replace known vars, keep unknown. */
export function substituteTemplateVars(
  body: string,
  variables: Record<string, string | number>,
): string {
  return body.replace(/\{\{(\w+)\}\}/g, (_match, key: string) =>
    variables[key] !== undefined ? String(variables[key]) : `{{${key}}}`,
  );
}

/**
 * The per-line breakdown for {{items_list}}: one line per purchase item,
 * "N. Name — qty Unit × unit price = line total". Line totals are the
 * DB-generated stored values — the SAME figures the details drawer shows
 * (master rule: never recalculate differently).
 */
export async function getPoItemsListBlock(
  businessId: number,
  purchaseId: number,
): Promise<string> {
  const rows = await db
    .select({
      productName: products.name,
      variantSku: productVariants.sku,
      quantity: purchaseItems.quantity,
      unitCost: purchaseItems.unitCost,
      total: purchaseItems.total,
      unitName: units.name,
    })
    .from(purchaseItems)
    .innerJoin(productVariants, eq(purchaseItems.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .leftJoin(units, eq(units.id, products.unitId))
    .where(
      and(
        eq(purchaseItems.purchaseId, purchaseId),
        eq(purchaseItems.businessId, businessId),
      ),
    )
    .orderBy(asc(purchaseItems.id));

  return rows
    .map((row, index) => {
      const name = row.variantSku
        ? `${row.productName} (${row.variantSku})`
        : row.productName;
      const unit = row.unitName ?? "units";
      return `${index + 1}. ${name} — ${Number(row.quantity)} ${unit} × ${formatMoney(row.unitCost, null)} = ${formatMoney(row.total, null)}`;
    })
    .join("\n");
}

async function getCustomPoTemplate(
  businessId: number,
  channel: PoTemplateChannel,
): Promise<string | null> {
  const [row] = await db
    .select({ body: commTemplates.body })
    .from(commTemplates)
    .where(
      and(
        eq(commTemplates.businessId, businessId),
        eq(commTemplates.templateKey, PO_TEMPLATE_KEY),
        eq(commTemplates.channel, channel),
        eq(commTemplates.isActive, true),
      ),
    )
    .limit(1);
  return row?.body ?? null;
}

export interface ResolvedPoMessage {
  message: string;
  /** True when a business-saved template was used (built-in otherwise). */
  usesCustomTemplate: boolean;
}

/** Draft resolution: business template → Bangla built-in, per channel. */
export async function resolvePoMessage(
  businessId: number,
  channel: PoTemplateChannel,
  variables: Record<string, string | number>,
): Promise<ResolvedPoMessage> {
  const custom = await getCustomPoTemplate(businessId, channel);
  if (custom) {
    return { message: substituteTemplateVars(custom, variables), usesCustomTemplate: true };
  }
  const builtIn =
    channel === "email" ? BUILT_IN_PO_EMAIL_BN : BUILT_IN_PO_WHATSAPP_BN;
  return { message: substituteTemplateVars(builtIn, variables), usesCustomTemplate: false };
}

/** The email subject follows the Bangla-first default (no custom key yet). */
export function resolvePoEmailSubject(
  variables: Record<string, string | number>,
): string {
  return substituteTemplateVars(BUILT_IN_PO_EMAIL_SUBJECT_BN, variables);
}

/** "Save as default" from the compose dialogs — upsert the business row. */
export async function savePoTemplate(
  businessId: number,
  channel: PoTemplateChannel,
  body: string,
): Promise<void> {
  await db
    .insert(commTemplates)
    .values({
      businessId,
      templateKey: PO_TEMPLATE_KEY,
      channel,
      name: "Purchase order message",
      body,
      isActive: true,
    })
    .onConflictDoUpdate({
      target: [
        commTemplates.businessId,
        commTemplates.templateKey,
        commTemplates.channel,
      ],
      set: { body, isActive: true, updatedAt: new Date() },
    });
}

/** "Reset to default" — remove the business row; built-ins take over. */
export async function resetPoTemplate(
  businessId: number,
  channel: PoTemplateChannel,
): Promise<void> {
  await db
    .delete(commTemplates)
    .where(
      and(
        eq(commTemplates.businessId, businessId),
        eq(commTemplates.templateKey, PO_TEMPLATE_KEY),
        eq(commTemplates.channel, channel),
      ),
    );
}
