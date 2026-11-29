import type { Request, Response } from "express";
import { getBusinessId } from "../../middleware/business.js";
import { getLocationId } from "../../middleware/location.js";
import { sendSafeError } from "../../utils/safeError.js";
import * as purchaseCommsService from "./purchaseComms.service.js";

/**
 * Purchase order document endpoints (Phase P1). Both are READ-ONLY
 * (purchases.view): rendering/downloading a document must never mutate the
 * purchase, inventory, or payments. The HTML and the PDF come from the
 * SAME renderer, so preview, print and download cannot disagree.
 */

function numericGuard(req: Request, res: Response): number | null {
  const purchaseId = Number(req.params.id);
  if (!Number.isInteger(purchaseId) || purchaseId <= 0) {
    res
      .status(400)
      .json({ success: false, message: "Invalid purchase order id." });
    return null;
  }
  return purchaseId;
}

export async function getPurchaseDocument(req: Request, res: Response) {
  try {
    const purchaseId = numericGuard(req, res);
    if (purchaseId === null) return;
    const document = await purchaseCommsService.getPurchaseDocumentHtml(
      getBusinessId(req),
      purchaseId,
      getLocationId(req),
    );
    // Raw HTML (not the JSON envelope) — the browser preview/iframe and the
    // print flow consume it directly.
    res.status(200).type("html").send(document.html);
  } catch (err) {
    return sendSafeError(
      res,
      err,
      "Unable to render the purchase order document.",
    );
  }
}

export async function getPurchaseDocumentPdf(req: Request, res: Response) {
  try {
    const purchaseId = numericGuard(req, res);
    if (purchaseId === null) return;
    const document = await purchaseCommsService.getPurchaseDocumentPdf(
      getBusinessId(req),
      purchaseId,
      getLocationId(req),
    );
    res
      .status(200)
      .type("application/pdf")
      .setHeader(
        "Content-Disposition",
        `attachment; filename="${document.filename}"`,
      )
      .send(document.pdf);
  } catch (err) {
    return sendSafeError(
      res,
      err,
      "Unable to generate the purchase order PDF.",
    );
  }
}
