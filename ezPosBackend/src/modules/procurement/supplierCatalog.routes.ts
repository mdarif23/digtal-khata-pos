import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { requireAuth } from "../../middleware/auth.js";
import { getBusinessId, requireBusinessContext, requireFullAccess } from "../../middleware/business.js";
import { getLocationId, requireLocationAccess } from "../../middleware/location.js";
import { requirePermission } from "../../middleware/permissions.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { catalogId, preferenceInput, supplierProductInput, supplierTermsInput } from "./supplierCatalog.schema.js";
import { findSupplierCatalogVariants, listSupplierCatalog, savePreferredSupplier, saveSupplierProduct, saveSupplierTerms } from "./supplierCatalog.service.js";

const router = Router();
const read = [requireAuth, requireBusinessContext(), requireLocationAccess(), requirePermission("purchases.view")] as const;
const write = [...read, requireFullAccess, requirePermission("suppliers.edit")] as const;
const root = "/api/procurement/suppliers/:supplierId";

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new BadRequestError(result.error.issues[0]?.message ?? "Invalid supplier catalog request.");
  return result.data;
}

function scope(req: Request) {
  return { businessId: getBusinessId(req), locationId: getLocationId(req), actorUserId: req.user!.id };
}

function idParam(req: Request, key: string) {
  return parse(z.string().regex(/^\d+$/).transform(Number).pipe(catalogId), req.params[key]);
}

router.get("/api/procurement/catalog/variants", ...read, async (req, res) => {
  try {
    const search = parse(z.string().trim().min(1).max(100), req.query.search);
    const activeOnly = parse(z.stringbool().default(false), req.query.activeOnly);
    const data = await findSupplierCatalogVariants(getBusinessId(req), search, activeOnly);
    res.set("Cache-Control", "private, no-store").json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to search for variants.");
  }
});

router.get(`${root}/products`, ...read, async (req, res) => {
  try {
    const page = parse(z.coerce.number().int().min(1).max(10000).default(1), req.query.page);
    const data = await listSupplierCatalog(scope(req), idParam(req, "supplierId"), page);
    res.set("Cache-Control", "private, no-store").json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to load the supplier catalog.");
  }
});

router.route(`${root}/products/:variantId`).all(...write).post(saveProduct).put(saveProduct);

async function saveProduct(req: Request, res: Response) {
  try {
    const creating = req.method === "POST";
    const data = await saveSupplierProduct(scope(req), idParam(req, "supplierId"), idParam(req, "variantId"), parse(supplierProductInput, req.body), creating);
    res.status(creating ? 201 : 200).json({ success: true, data });
  } catch (error) {
    sendSafeError(res, error, "Unable to save the supplier product.");
  }
}

router.put(`${root}/commercial-terms`, ...write, async (req, res) => {
  try {
    await saveSupplierTerms(scope(req), idParam(req, "supplierId"), parse(supplierTermsInput, req.body));
    res.json({ success: true });
  } catch (error) {
    sendSafeError(res, error, "Unable to save supplier terms.");
  }
});

router.put(`${root}/preference`, ...write, async (req, res) => {
  try {
    await savePreferredSupplier(scope(req), idParam(req, "supplierId"), parse(preferenceInput, req.body));
    res.json({ success: true });
  } catch (error) {
    sendSafeError(res, error, "Unable to save the supplier preference.");
  }
});

export default router;
