import { and, asc, eq, ilike, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../../db/schema/index.js";
import { businesses } from "../../db/schema/businesses.js";
import { locations } from "../../db/schema/locations.js";
import { products } from "../../db/schema/products.js";
import { productVariants } from "../../db/schema/productVariants.js";
import { preferredSuppliers, supplierCommercialTerms, supplierProducts, supplierPurchaseUnits, supplierServiceLocations } from "../../db/schema/supplierCatalog.js";
import { supplierLeadTimes } from "../../db/schema/supplierLeadTimes.js";
import { suppliers } from "../../db/schema/suppliers.js";
import { type DbLike, recordAuditInTx } from "../../services/audit.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { resolveUomContext } from "../uom/uom.service.js";
import type { PreferenceInput, SupplierProductInput, SupplierTermsInput } from "./supplierCatalog.schema.js";

export interface CatalogScope {
  businessId: number;
  locationId: number;
  actorUserId: number;
}

function supplierScope(businessId: number, supplierId: number) {
  return and(eq(suppliers.businessId, businessId), eq(suppliers.id, supplierId));
}

function catalogScope(businessId: number, supplierId: number) {
  return and(eq(supplierProducts.businessId, businessId), eq(supplierProducts.supplierId, supplierId));
}

async function getSupplierForUpdate(tx: DbLike, businessId: number, supplierId: number) {
  const [supplier] = await tx.select({ status: suppliers.status, currency: businesses.currency,
    today: sql<string>`(now() AT TIME ZONE ${businesses.timezone})::date::text` })
    .from(suppliers).innerJoin(businesses, eq(businesses.id, suppliers.businessId))
    .where(supplierScope(businessId, supplierId)).for("update", { of: suppliers });
  if (!supplier) throw new NotFoundError("Supplier not found.");
  return supplier;
}

export async function listSupplierCatalog(scope: CatalogScope, supplierId: number, page: number) {
  const { businessId, locationId } = scope;
  return db.transaction(async (tx) => {
    const [supplier] = await tx.select({ terms: supplierCommercialTerms, currency: businesses.currency })
      .from(suppliers).innerJoin(businesses, eq(businesses.id, suppliers.businessId))
      .leftJoin(supplierCommercialTerms, and(eq(supplierCommercialTerms.businessId, businessId), eq(supplierCommercialTerms.supplierId, supplierId)))
      .where(supplierScope(businessId, supplierId));
    if (!supplier) throw new NotFoundError("Supplier not found.");
    const pageSize = 20;
    const rows = await tx.select({ entry: supplierProducts, productName: products.name,
      productId: products.id, sku: productVariants.sku, leadTimeDays: supplierLeadTimes.leadTimeDays })
      .from(supplierProducts)
      .innerJoin(productVariants, and(eq(productVariants.id, supplierProducts.variantId), eq(productVariants.businessId, businessId)))
      .innerJoin(products, and(eq(products.id, productVariants.productId), eq(products.businessId, businessId)))
      .leftJoin(supplierLeadTimes, and(eq(supplierLeadTimes.businessId, businessId),
        eq(supplierLeadTimes.supplierId, supplierId), eq(supplierLeadTimes.variantId, supplierProducts.variantId)))
      .where(catalogScope(businessId, supplierId)).orderBy(asc(products.name), asc(supplierProducts.id))
      .limit(pageSize + 1).offset((page - 1) * pageSize);
    const entries = rows.slice(0, pageSize);
    const entryIds = entries.map(({ entry }) => entry.id);
    const offers = entryIds.length ? await tx.select().from(supplierPurchaseUnits)
      .where(and(eq(supplierPurchaseUnits.businessId, businessId), inArray(supplierPurchaseUnits.supplierProductId, entryIds)))
      .orderBy(asc(supplierPurchaseUnits.id)) : [];
    const preferences = await tx.select({ productId: preferredSuppliers.productId, variantId: preferredSuppliers.variantId, locationId: preferredSuppliers.locationId })
      .from(preferredSuppliers)
      .where(and(eq(preferredSuppliers.businessId, businessId), eq(preferredSuppliers.supplierId, supplierId),
        or(isNull(preferredSuppliers.locationId), eq(preferredSuppliers.locationId, locationId)),
        or(and(isNull(preferredSuppliers.productId), isNull(preferredSuppliers.variantId)),
          inArray(preferredSuppliers.productId, entries.map((entry) => entry.productId)),
          inArray(preferredSuppliers.variantId, entries.map(({ entry }) => entry.variantId)))));
    const serviceLocation = await tx.select({ locationId: supplierServiceLocations.locationId })
      .from(supplierServiceLocations).where(and(eq(supplierServiceLocations.businessId, businessId),
        eq(supplierServiceLocations.supplierId, supplierId), eq(supplierServiceLocations.locationId, locationId)));
    return {
      entries: entries.map(({ entry, ...variant }) => ({
        ...entry, ...variant, offers: offers.filter((offer) => offer.supplierProductId === entry.id),
      })),
      hasNextPage: rows.length > pageSize,
      terms: supplier.terms,
      currency: supplier.currency,
      preferences,
      servesCurrentLocation: serviceLocation.length > 0,
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export function findSupplierCatalogVariants(businessId: number, search: string, activeOnly: boolean) {
  const pattern = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
  return db.select({ variantId: productVariants.id, productName: products.name, sku: productVariants.sku })
    .from(productVariants).innerJoin(products, and(eq(products.id, productVariants.productId), eq(products.businessId, businessId)))
    .where(and(eq(productVariants.businessId, businessId), or(isNull(products.status), ne(products.status, "deleted")),
      activeOnly ? eq(productVariants.status, "active") : or(isNull(productVariants.status), ne(productVariants.status, "deleted")),
      or(ilike(products.name, pattern), ilike(productVariants.sku, pattern))))
    .orderBy(asc(products.name), asc(productVariants.id)).limit(25);
}

export async function saveSupplierProduct(scope: CatalogScope, supplierId: number, variantId: number, input: SupplierProductInput, creating: boolean) {
  const { businessId, locationId, actorUserId } = scope;
  return db.transaction(async (tx) => {
    const { currency, today } = await getSupplierForUpdate(tx, businessId, supplierId);
    const [variant] = await tx.select({ productId: productVariants.productId }).from(productVariants)
      .innerJoin(products, and(eq(products.id, productVariants.productId), eq(products.businessId, businessId)))
      .where(and(eq(productVariants.businessId, businessId), eq(productVariants.id, variantId),
        or(isNull(products.status), ne(products.status, "deleted")),
        or(isNull(productVariants.status), ne(productVariants.status, "deleted"))));
    if (!variant) throw new NotFoundError("Variant not found.");
    const { offers, leadTimeDays, ...details } = input;
    if (details.availabilityCheckedOn !== null && details.availabilityCheckedOn > today) {
      throw new BadRequestError("Availability evidence cannot be dated in the future.");
    }
    const returning = { id: supplierProducts.id };
    const [entry] = creating
      ? await tx.insert(supplierProducts).values({ businessId, supplierId, variantId, ...details })
        .onConflictDoNothing({ target: [supplierProducts.businessId, supplierProducts.supplierId, supplierProducts.variantId] }).returning(returning)
      : await tx.update(supplierProducts).set({ ...details, updatedAt: new Date() })
        .where(and(catalogScope(businessId, supplierId), eq(supplierProducts.variantId, variantId))).returning(returning);
    if (!entry) {
      if (creating) throw new ConflictError("This variant is already linked. Open its catalog entry to edit it.");
      throw new NotFoundError("Supplier catalog entry not found.");
    }
    const supplierProductId = entry.id;
    const offerScope = and(eq(supplierPurchaseUnits.businessId, businessId), eq(supplierPurchaseUnits.supplierProductId, supplierProductId));
    const previous = await tx.select().from(supplierPurchaseUnits).where(offerScope);
    const savedOfferIds = new Set<number>();
    for (const offer of offers) {
      if (offer.quotedOn !== null && offer.quotedOn > today) throw new BadRequestError("Quote date cannot be in the future.");
      const old = previous.find((row) => row.uomConversionId === offer.uomConversionId);
      const sameBaseQuote = old && old.quotedPrice === offer.quotedPrice && old.quotedOn === offer.quotedOn;
      const priceTiers = offer.priceTiers ?? (sameBaseQuote && offer.quotedPrice !== null ? old.priceTiers : []);
      const sameTiers = old?.priceTiers.length === priceTiers.length && priceTiers.every((tier, index) =>
        old.priceTiers[index]?.minimumQuantity === tier.minimumQuantity && old.priceTiers[index]?.unitPrice === tier.unitPrice);
      const unchanged = sameBaseQuote && sameTiers && old.validThrough === offer.validThrough &&
        old.minimumQuantity === offer.minimumQuantity && old.orderIncrement === offer.orderIncrement;
      if (unchanged) {
        savedOfferIds.add(old.id);
        continue;
      }
      const unit = await resolveUomContext(tx, businessId, variant.productId, variantId, offer.uomConversionId);
      if (unit.conversion && !unit.conversion.isPurchaseEnabled) throw new BadRequestError("That unit is disabled for purchases.");
      if (sameBaseQuote && old.quotedPrice !== null && old.conversionFactor !== unit.factor) {
        throw new ConflictError("The conversion changed. Remove the old quote or record a new quote for this unit.");
      }
      const values = { ...offer, priceTiers, conversionFactor: unit.factor, unitName: unit.unit.name, currency: sameBaseQuote && old.quotedPrice !== null ? old.currency : currency };
      const [saved] = old
        ? await tx.update(supplierPurchaseUnits).set(values).where(and(offerScope, eq(supplierPurchaseUnits.id, old.id))).returning()
        : await tx.insert(supplierPurchaseUnits).values({ ...values, businessId, supplierProductId }).returning();
      savedOfferIds.add(saved!.id);
    }
    const removedIds = previous.filter((old) => !savedOfferIds.has(old.id)).map((old) => old.id);
    if (removedIds.length) await tx.delete(supplierPurchaseUnits).where(and(offerScope, inArray(supplierPurchaseUnits.id, removedIds)));
    const leadScope = and(eq(supplierLeadTimes.businessId, businessId), eq(supplierLeadTimes.supplierId, supplierId), eq(supplierLeadTimes.variantId, variantId));
    if (leadTimeDays === null) {
      await tx.delete(supplierLeadTimes).where(leadScope);
    } else {
      await tx.insert(supplierLeadTimes).values({ businessId, supplierId, variantId, leadTimeDays })
        .onConflictDoUpdate({ target: [supplierLeadTimes.businessId, supplierLeadTimes.supplierId, supplierLeadTimes.variantId],
          set: { leadTimeDays, updatedAt: new Date() } });
    }
    await recordAuditInTx(tx, { businessId, locationId, actorUserId, action: "supplier.catalog.saved",
      entityType: "supplier_product", entityId: supplierProductId, metadata: { supplierId, variantId, offerCount: offers.length } });
    return { id: supplierProductId };
  });
}

export async function saveSupplierTerms(scope: CatalogScope, supplierId: number, input: SupplierTermsInput) {
  const { businessId, locationId, actorUserId } = scope;
  const { servesCurrentLocation, ...terms } = input;
  return db.transaction(async (tx) => {
    const { currency } = await getSupplierForUpdate(tx, businessId, supplierId);
    await tx.insert(supplierCommercialTerms).values({ businessId, supplierId, currency, ...terms })
      .onConflictDoUpdate({ target: supplierCommercialTerms.supplierId, set: { currency, ...terms } });
    if (servesCurrentLocation) {
      await tx.insert(supplierServiceLocations).values({ businessId, supplierId, locationId }).onConflictDoNothing();
    } else {
      await tx.delete(supplierServiceLocations).where(and(eq(supplierServiceLocations.businessId, businessId),
        eq(supplierServiceLocations.supplierId, supplierId), eq(supplierServiceLocations.locationId, locationId)));
    }
    await recordAuditInTx(tx, { businessId, locationId, actorUserId, action: "supplier.terms.saved",
      entityType: "supplier", entityId: supplierId, metadata: { servesLocation: servesCurrentLocation } });
  });
}

export async function savePreferredSupplier(scope: CatalogScope, supplierId: number, input: PreferenceInput) {
  const { businessId, actorUserId } = scope;
  const locationId = input.atLocation ? scope.locationId : null;
  const productId = input.scope === "product" ? input.targetId : null;
  const variantId = input.scope === "variant" ? input.targetId : null;
  const match = and(eq(preferredSuppliers.businessId, businessId),
    locationId === null ? isNull(preferredSuppliers.locationId) : eq(preferredSuppliers.locationId, locationId),
    productId === null ? isNull(preferredSuppliers.productId) : eq(preferredSuppliers.productId, productId),
    variantId === null ? isNull(preferredSuppliers.variantId) : eq(preferredSuppliers.variantId, variantId));
  return db.transaction(async (tx) => {
    const supplier = await getSupplierForUpdate(tx, businessId, supplierId);
    if (input.preferred) {
      if (supplier.status !== "active") throw new BadRequestError("Choose an active supplier.");
      if (productId !== null || variantId !== null) {
        const [entry] = await tx.select({ id: supplierProducts.id }).from(supplierProducts)
          .innerJoin(productVariants, and(eq(productVariants.businessId, businessId), eq(productVariants.id, supplierProducts.variantId)))
          .where(and(catalogScope(businessId, supplierId), ne(supplierProducts.availability, "discontinued"),
            productId === null ? eq(supplierProducts.variantId, variantId!) : eq(productVariants.productId, productId))).limit(1);
        if (!entry) throw new BadRequestError("Link an offered variant before setting this preference.");
      }
      await tx.insert(preferredSuppliers).values({ businessId, locationId, productId, variantId, supplierId })
        .onConflictDoUpdate({ target: [preferredSuppliers.businessId, preferredSuppliers.locationId,
          preferredSuppliers.productId, preferredSuppliers.variantId], set: { supplierId } });
    } else {
      await tx.delete(preferredSuppliers).where(and(match, eq(preferredSuppliers.supplierId, supplierId)));
    }
    await recordAuditInTx(tx, { businessId, locationId, actorUserId, action: "supplier.preference.saved",
      entityType: "supplier", entityId: supplierId, metadata: { productId, variantId, preferred: input.preferred } });
  });
}
