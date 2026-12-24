import { Router, type Request, type Response } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { requireBusinessContext } from "../../middleware/business.js";
import { requirePermission } from "../../middleware/permissions.js";
import { getBusinessId } from "../../middleware/business.js";
import { sendSafeError } from "../../utils/safeError.js";
import { env } from "../../config/env.js";
import {
  deleteProductImage,
  listProductImages,
  presignProductImage,
  registerProductImage,
} from "./productImages.service.js";

import { raw } from "express";
import { requireFullAccess } from "../../middleware/business.js";
import { requireLocationAccess } from "../../middleware/location.js";
import { acceptUpload } from "./productImages.service.js";
import { rateLimit } from "express-rate-limit";
const router = Router();
router.put(
  "/api/media/session/:key",
  rateLimit({ windowMs: 60000, limit: 60 }),
  raw({
    type: "image/*",
    inflate: false,
    limit: env.mediaMaxUploadMb * 1048576,
  }),
  async (req, res) => {
    await acceptUpload(String(req.params.key), req.body);
    res.sendStatus(204);
  },
);

router.post(
  "/api/products/:id/images/presign",
  requireAuth,
  requireBusinessContext(),
  requireLocationAccess(),
  requireFullAccess,
  requirePermission("products.edit"),
  async (req: Request, res: Response) => {
    try {
      const data = await presignProductImage({
        businessId: getBusinessId(req),
        productId: Number(req.params.id),
        contentType: String(req.body?.contentType ?? ""),
        actorUserId: req.user!.id,
        sizeBytes: Number(req.body?.sizeBytes ?? 0),
        maxMb: env.mediaMaxUploadMb,
      });
      res.status(200).json({ success: true, data });
    } catch (err) {
      sendSafeError(res, err, "Unable to sign the image upload.");
    }
  },
);

router.post(
  "/api/products/:id/images",
  requireAuth,
  requireBusinessContext(),
  requireLocationAccess(),
  requireFullAccess,
  requirePermission("products.edit"),
  async (req: Request, res: Response) => {
    try {
      const row = await registerProductImage({
        businessId: getBusinessId(req),
        productId: Number(req.params.id),
        actorUserId: req.user!.id,
        objectKey: String(req.body?.objectKey ?? ""),
        contentType: String(req.body?.contentType ?? ""),
      });
      res.status(201).json({ success: true, data: row });
    } catch (err) {
      sendSafeError(res, err, "Unable to attach the image.");
    }
  },
);

router.get(
  "/api/products/:id/images",
  requireAuth,
  requireBusinessContext(),
  requireLocationAccess(),
  requirePermission("products.view"),
  async (req: Request, res: Response) => {
    try {
      const rows = await listProductImages(
        getBusinessId(req),
        Number(req.params.id),
      );
      res.status(200).json({ success: true, data: rows });
    } catch (err) {
      sendSafeError(res, err, "Unable to load product images.");
    }
  },
);

router.delete(
  "/api/products/:id/images/:imageId",
  requireAuth,
  requireBusinessContext(),
  requireLocationAccess(),
  requireFullAccess,
  requirePermission("products.edit"),
  async (req: Request, res: Response) => {
    try {
      const data = await deleteProductImage({
        businessId: getBusinessId(req),
        productId: Number(req.params.id),
        imageId: Number(req.params.imageId),
        actorUserId: req.user!.id,
      });
      res.status(200).json({ success: true, data });
    } catch (err) {
      sendSafeError(res, err, "Unable to remove the image.");
    }
  },
);

export default router;
