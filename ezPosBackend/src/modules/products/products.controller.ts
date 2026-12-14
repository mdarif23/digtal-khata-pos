import { readBulkList } from "../sales/checkoutQueue.js";
import type { Request, Response } from "express";
import * as productsService from "./products.service.js";
import { getBusinessId } from "../../middleware/business.js";
import { getLocationId } from "../../middleware/location.js";
import { sendSafeError } from "../../utils/safeError.js";
import { publishRealtime } from "../realtime/realtime.service.js";
import { z } from "zod";
import { callerHasPermission } from "../../middleware/permissions.js";
import { stripCostData } from "../../rbac/sanitize.js";

const stockAdjustmentSchema = z.object({
  newQuantity: z.number().int().min(0),
  reason: z.enum([
    "count_correction",
    "damaged",
    "expired",
    "lost",
    "found",
  ]),
  batchNumber: z.string().trim().min(1).max(100).optional(),
  unitCost: z.number().finite().min(0).optional(),
  serialNumbers: z.array(z.string().trim().min(1).max(100)).optional(),
  notes: z.string().trim().max(500).optional(),
  approvalToken: z.string().regex(/^[0-9a-f]{48}$/).optional(),
});
const catalogId = z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(z.number().max(2147483647)).optional();
const catalogPage = z.object({
  categoryId: catalogId, brandId: catalogId, variantId: catalogId,
  status: z.enum(["all", "active", "inactive", "draft"]).optional(),
  stock: z.enum(["in-stock", "low-stock", "out-of-stock"]).optional(),
  search: z.string().trim().min(1).max(120).optional(),
  pageSize: z.string().regex(/^[1-9]\d{0,3}$/).transform(Number).pipe(z.number().max(500)),
  afterId: z.string().regex(/^(0|[1-9]\d{0,9})$/).transform(Number).pipe(z.number().max(2147483647)).optional(),
});

export async function getCatalogOverview(req: Request, res: Response) {
  try {
    const business = getBusinessId(req);
    const location = getLocationId(req);
    const costs = callerHasPermission(req, "products.view_cost");
    const overview = await readBulkList(business, () => productsService.getCatalogOverview(business, location, costs));
    res.json(overview);
  } catch (err) {
    sendSafeError(res, err, "Unable to calculate inventory totals.");
  }
}

export async function getProducts(req: Request, res: Response) {
  try {
    const businessId = getBusinessId(req);
    const locationId = getLocationId(req);
    const includeCosts = callerHasPermission(req, "products.view_cost");
    const paging = Object.keys(catalogPage.shape).some(key => req.query[key] !== undefined);
    const parsed = paging ? catalogPage.safeParse(req.query) : undefined;
    if (parsed && !parsed.success) {
      res.status(400).json({ message: "Provide a page size from 1 to 500 and a valid product cursor." });
      return;
    }
    const page = parsed?.data;
    const read = () => productsService.getAllProducts(
      businessId, locationId, includeCosts, page && { ...page, afterId: page.afterId ?? 0, limit: page.pageSize + 1 },
    );
    const data = page && page.pageSize <= 100 ? await read() : await readBulkList(businessId, read);
    const items = page ? data.slice(0, page.pageSize) : data;
    const visible = includeCosts ? items : stripCostData(items);
    res.json(page ? {
      items: visible,
      nextAfterId: data.length > page.pageSize ? items.at(-1)!.id : null,
    } : visible);
  } catch (err) {
    sendSafeError(res, err, "Unable to load products.");
  }
}
export async function createProduct(req: Request, res: Response) {
  try {
    const created = await productsService.createProduct(
      getBusinessId(req),
      req.body,
    );
    res.status(201).json(created);
  } catch (err) {
    sendSafeError(res, err, "Unable to create the product.");
  }
}
export async function decrementQuantity(req: Request, res: Response) {
  try {
    const id = Number(req.params.id);
    const { quantity } = req.body;
    await productsService.decrementQuantity(id, quantity);
    res.status(200).json({ message: "Quantity updated" });
  } catch (err) {
    sendSafeError(res, err, "Unable to update the quantity.");
  }
}
export async function incrementQuantity(req: Request, res: Response) {
  try {
    const id = Number(req.params.id);
    const { quantity } = req.body;
    await productsService.incrementQuantity(id, quantity);
    res.status(200).json({ message: "Quantity updated" });
  } catch (err) {
    sendSafeError(res, err, "Unable to update the quantity.");
  }
}
export async function restoreQuantity(req: Request, res: Response) {
  try {
    const id = Number(req.params.id);
    const { quantity, sold_quantity } = req.body;
    await productsService.restoreQuantity(id, quantity, sold_quantity);
    res.status(200).json({ message: "Quantity restored" });
  } catch (err) {
    sendSafeError(res, err, "Unable to restore the quantity.");
  }
}
export async function restoreAllQuantity(req: Request, res: Response) {
  try {
    const id = Number(req.params.id);
    const { products_quantity, sold_quantity } = req.body;
    await productsService.restoreAllQuantity(
      id,
      products_quantity,
      sold_quantity,
    );
    res.status(200).json({ message: "Quantity restored" });
  } catch (err) {
    sendSafeError(res, err, "Unable to restore the quantity.");
  }
}
export async function customQuantity(req: Request, res: Response) {
  try {
    const id = Number(req.params.id);
    const { new_quantity, prev_quantity, products_quantity } = req.body;
    await productsService.adjustCustomQuantity(
      id,
      new_quantity,
      prev_quantity,
      products_quantity,
    );
    res.status(200).json({ message: "Quantity updated" });
  } catch (err) {
    sendSafeError(res, err, "Unable to update the quantity.");
  }
}
export async function updateStock(req: Request, res: Response) {
  try {
    const id = Number(req.params.id);
    const { newStock, status } = req.body;
    await productsService.updateStock(getBusinessId(req), id, newStock, status);
    res.status(200).json({ message: "Stock updated" });
  } catch (err) {
    sendSafeError(res, err, "Unable to update the stock status.");
  }
}
export async function adjustVariantStock(req: Request, res: Response) {
  try {
    const variantId = Number(req.params.variantId);
    if (!Number.isInteger(variantId) || variantId < 1) {
      return res.status(400).json({ success: false, message: "Invalid product variant ID." });
    }
    const parsed = stockAdjustmentSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: parsed.error.issues.map((issue) => issue.message).join(" "),
      });
    }
    const result = await productsService.adjustVariantStock(
      getBusinessId(req),
      getLocationId(req),
      variantId,
      parsed.data,
      req.user!.id,
    );
    publishRealtime(getBusinessId(req), getLocationId(req), {
      kind: "product.changed",
      locationId: getLocationId(req),
    });
    res.status(200).json({
      message: "Stock adjusted",
      data: result,
    });
  } catch (err) {
    sendSafeError(res, err, "Unable to adjust the stock.");
  }
}
export async function duplicateProduct(req: Request, res: Response) {
  try {
    const id = Number(req.params.id);
    const created = await productsService.duplicateProduct(getBusinessId(req), id);
    if (!created) {
      return res.status(404).json({ message: "Product not found" });
    }
    res.status(201).json(created);
  } catch (err) {
    sendSafeError(res, err, "Unable to duplicate the product.");
  }
}
export async function patchProduct(req: Request, res: Response) {
  try {
    const id = Number(req.params.id);
    const updates = req.body;
    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: "No fields to update" });
    }
    await productsService.patchProduct(getBusinessId(req), id, updates);
    res.status(200).json({ message: "Product updated" });
  } catch (err) {
    sendSafeError(res, err, "Unable to update the product.");
  }
}
