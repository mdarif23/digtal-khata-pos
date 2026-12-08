import type { Request, Response } from "express";
import { getBusinessId } from "../../middleware/business.js";
import { getLocationId } from "../../middleware/location.js";
import { sendSafeError } from "../../utils/safeError.js";
import * as purchaseCommsService from "./purchaseComms.service.js";
import * as whatsappService from "./whatsapp.service.js";
import * as emailService from "./email.send.js";
import {
  communicationStatusSchema,
  communicationsListSchema,
  prepareWhatsAppSchema,
  retryPurchaseEmailSchema,
  poTemplateChannelParamSchema,
  poTemplateSchema,
  sendPurchaseEmailSchema,
  supplierResponseListSchema,
  supplierResponseSchema,
} from "./communication.schema.js";
import {
  resetPoTemplate,
  savePoTemplate,
} from "./poTemplates.js";
import * as supplierResponseService from "./supplierResponse.service.js";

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

/** Numeric guard for the communication record id path segment. */
function numericCommGuard(req: Request, res: Response): number | null {
  const communicationId = Number(req.params.commId);
  if (!Number.isInteger(communicationId) || communicationId <= 0) {
    res
      .status(400)
      .json({ success: false, message: "Invalid communication id." });
    return null;
  }
  return communicationId;
}

export async function getWhatsAppDraft(req: Request, res: Response) {
  try {
    const purchaseId = numericGuard(req, res);
    if (purchaseId === null) return;
    const draft = await whatsappService.getWhatsAppDraft(
      getBusinessId(req),
      purchaseId,
    );
    res.status(200).json({ success: true, data: draft });
  } catch (err) {
    return sendSafeError(
      res,
      err,
      "Unable to prepare the WhatsApp message.",
    );
  }
}

export async function prepareWhatsApp(req: Request, res: Response) {
  try {
    const purchaseId = numericGuard(req, res);
    if (purchaseId === null) return;
    const parsed = prepareWhatsAppSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid WhatsApp message.",
        errors: parsed.error.flatten(),
      });
    }
    const prepared = await whatsappService.prepareWhatsAppCommunication(
      getBusinessId(req),
      purchaseId,
      req.user!.id,
      parsed.data,
    );
    res.status(201).json({ success: true, data: prepared });
  } catch (err) {
    return sendSafeError(
      res,
      err,
      "Unable to record the WhatsApp communication.",
    );
  }
}

export async function markCommunicationOpened(req: Request, res: Response) {
  try {
    const purchaseId = numericGuard(req, res);
    const communicationId = numericCommGuard(req, res);
    if (purchaseId === null || communicationId === null) return;
    const parsed = communicationStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid communication status.",
        errors: parsed.error.flatten(),
      });
    }
    const updated = await whatsappService.markWhatsAppOpened(
      getBusinessId(req),
      purchaseId,
      communicationId,
    );
    res.status(200).json({ success: true, data: updated });
  } catch (err) {
    return sendSafeError(
      res,
      err,
      "Unable to update the communication.",
    );
  }
}

export async function confirmCommunicationSent(req: Request, res: Response) {
  try {
    const purchaseId = numericGuard(req, res);
    const communicationId = numericCommGuard(req, res);
    if (purchaseId === null || communicationId === null) return;
    const confirmed = await whatsappService.confirmWhatsAppSent(
      getBusinessId(req),
      purchaseId,
      communicationId,
      req.user!.id,
    );
    res.status(200).json({ success: true, data: confirmed });
  } catch (err) {
    return sendSafeError(
      res,
      err,
      "Unable to confirm the communication.",
    );
  }
}

export async function listPurchaseCommunications(req: Request, res: Response) {
  try {
    const purchaseId = numericGuard(req, res);
    if (purchaseId === null) return;
    const parsed = communicationsListSchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid query parameters.",
        errors: parsed.error.flatten(),
      });
    }
    const result = await whatsappService.listCommunications(
      getBusinessId(req),
      purchaseId,
      parsed.data.limit,
      parsed.data.offset,
    );
    res.status(200).json({ success: true, data: result });
  } catch (err) {
    return sendSafeError(
      res,
      err,
      "Unable to load the communication history.",
    );
  }
}

// ---- Phase P3: email with PDF attachment -----------------------------------

export async function getEmailDraft(req: Request, res: Response) {
  try {
    const purchaseId = numericGuard(req, res);
    if (purchaseId === null) return;
    const draft = await emailService.getEmailDraft(
      getBusinessId(req),
      purchaseId,
    );
    res.status(200).json({ success: true, data: draft });
  } catch (err) {
    return sendSafeError(res, err, "Unable to prepare the email draft.");
  }
}

export async function sendPurchaseEmail(req: Request, res: Response) {
  try {
    const purchaseId = numericGuard(req, res);
    if (purchaseId === null) return;
    const parsed = sendPurchaseEmailSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid email data.",
        errors: parsed.error.flatten(),
      });
    }
    const result = await emailService.sendPurchaseOrderEmail(
      getBusinessId(req),
      purchaseId,
      getLocationId(req),
      req.user!.id,
      parsed.data,
    );
    res.status(201).json({ success: true, data: result });
  } catch (err) {
    return sendSafeError(res, err, "Unable to send the purchase order email.");
  }
}

export async function retryPurchaseEmail(req: Request, res: Response) {
  try {
    const purchaseId = numericGuard(req, res);
    const communicationId = numericCommGuard(req, res);
    if (purchaseId === null || communicationId === null) return;
    const parsed = retryPurchaseEmailSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid retry data.",
        errors: parsed.error.flatten(),
      });
    }
    const result = await emailService.retryFailedPurchaseEmail(
      getBusinessId(req),
      purchaseId,
      communicationId,
      getLocationId(req),
      req.user!.id,
      parsed.data.confirmDuplicate === true,
    );
    res.status(201).json({ success: true, data: result });
  } catch (err) {
    return sendSafeError(res, err, "Unable to retry the email.");
  }
}
// ---- Phase P5: manual supplier response ------------------------------------
// A response is a SEPARATE status concept from the purchase lifecycle:
// recording one writes ONLY the response history + current-status columns.
// Supplier acceptance never marks goods received; a rejection never alters
// the purchase. Gated purchases.edit (same gravity as outstanding-res).

export async function recordSupplierResponse(req: Request, res: Response) {
  try {
    const purchaseId = numericGuard(req, res);
    if (purchaseId === null) return;
    const parsed = supplierResponseSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid supplier response.",
        errors: parsed.error.flatten(),
      });
    }
    const result = await supplierResponseService.recordSupplierResponse(
      getBusinessId(req),
      purchaseId,
      req.user!.id,
      parsed.data,
    );
    res.status(201).json({ success: true, data: result });
  } catch (err) {
    return sendSafeError(res, err, "Unable to record the supplier response.");
  }
}

export async function listSupplierResponses(req: Request, res: Response) {
  try {
    const purchaseId = numericGuard(req, res);
    if (purchaseId === null) return;
    const parsed = supplierResponseListSchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid query parameters.",
        errors: parsed.error.flatten(),
      });
    }
    const result = await supplierResponseService.listSupplierResponses(
      getBusinessId(req),
      purchaseId,
      parsed.data.limit,
      parsed.data.offset,
    );
    res.status(200).json({ success: true, data: result });
  } catch (err) {
    return sendSafeError(res, err, "Unable to load the supplier response history.");
  }
}
// ---- Phase P5 follow-up: the business's default PO message ------------------
// Same storage as the Comms settings page (comm_templates, key
// `purchase_order`) but gated by purchases.communicate so the staff who
// send POs can save their own default right from the compose dialog.

export async function savePurchaseMessageTemplate(req: Request, res: Response) {
  try {
    const parsed = poTemplateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid default message.",
        errors: parsed.error.flatten(),
      });
    }
    await savePoTemplate(getBusinessId(req), parsed.data.channel, parsed.data.body);
    res.status(200).json({ success: true, data: { usesCustomTemplate: true } });
  } catch (err) {
    return sendSafeError(res, err, "Unable to save the default message.");
  }
}

export async function resetPurchaseMessageTemplate(req: Request, res: Response) {
  try {
    const parsed = poTemplateChannelParamSchema.safeParse(req.params);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: "Invalid channel.",
        errors: parsed.error.flatten(),
      });
    }
    await resetPoTemplate(getBusinessId(req), parsed.data.channel);
    res.status(200).json({ success: true, data: { usesCustomTemplate: false } });
  } catch (err) {
    return sendSafeError(res, err, "Unable to reset the default message.");
  }
}
