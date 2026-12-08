import type { Request, Response } from "express";
import { z } from "zod";
import { getBusinessId } from "../../middleware/business.js";
import { BadRequestError } from "../../utils/handleError.js";
import { sendSafeError } from "../../utils/safeError.js";
import { DEPOSIT_HEADERS, MAX_SETTLEMENT_CSV_CHARS, SETTLEMENT_HEADERS } from "./sslcommerzSettlementCsv.js";
import {
  getSslcommerzPayout, importSslcommerzPayoutCsv, listSslcommerzBankAccounts, listSslcommerzPayouts,
  postSslcommerzPayout, rematchSslcommerzPayout, setSslcommerzPayoutApproval,
} from "./sslcommerzPayouts.service.js";

const importKind = z.enum(["settlement", "deposit"]);
const fileInput = z.object({
  kind: importKind,
  filename: z.string().trim().min(5).max(200).regex(/^[^/\\\x00-\x1f]+\.csv$/i),
  csv: z.string().min(1).max(MAX_SETTLEMENT_CSV_CHARS),
});

function positiveInt(value: unknown, max: number) {
  const parsed = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().max(max)).safeParse(value);
  if (!parsed.success) throw new BadRequestError("Invalid payout ID or page.");
  return parsed.data;
}

export async function list(req: Request, res: Response) {
  try {
    return res.json(await listSslcommerzPayouts(getBusinessId(req), positiveInt(req.query.page ?? "1", 10_000)));
  } catch (error) {
    return sendSafeError(res, error, "Unable to load SSLCommerz payouts.");
  }
}

export async function detail(req: Request, res: Response) {
  try {
    return res.json(await getSslcommerzPayout(getBusinessId(req), positiveInt(req.params.id, 2_147_483_647)));
  } catch (error) {
    return sendSafeError(res, error, "Unable to load the SSLCommerz payout.");
  }
}

export async function importCsv(req: Request, res: Response) {
  try {
    const parsed = fileInput.safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Select a settlement or merchant deposit CSV of at most 60,000 characters.");
    const result = await importSslcommerzPayoutCsv({
      ...parsed.data, businessId: getBusinessId(req), actorUserId: req.user!.id,
    });
    return res.status(result.duplicate ? 200 : 201).json(result);
  } catch (error) {
    return sendSafeError(res, error, "Unable to import the SSLCommerz payout file.");
  }
}

export async function rematch(req: Request, res: Response) {
  try {
    return res.json(await rematchSslcommerzPayout(getBusinessId(req), positiveInt(req.params.id, 2_147_483_647), req.user!.id));
  } catch (error) {
    return sendSafeError(res, error, "Unable to rematch the SSLCommerz payout.");
  }
}

export async function setApproval(req: Request, res: Response) {
  try {
    const parsed = z.object({ approved: z.boolean() }).safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Select whether the payout is approved.");
    return res.json(await setSslcommerzPayoutApproval(
      getBusinessId(req), positiveInt(req.params.id, 2_147_483_647), req.user!.id, parsed.data.approved,
    ));
  } catch (error) {
    return sendSafeError(res, error, "Unable to change the payout approval.");
  }
}

export async function postingAccounts(req: Request, res: Response) {
  try {
    return res.json(await listSslcommerzBankAccounts(getBusinessId(req)));
  } catch (error) {
    return sendSafeError(res, error, "Unable to load bank accounts for payout posting.");
  }
}

export async function post(req: Request, res: Response) {
  try {
    const parsed = z.object({ bankAccountId: z.number().int().positive().max(2_147_483_647) }).safeParse(req.body);
    if (!parsed.success) throw new BadRequestError("Select a bank account for the merchant deposit.");
    return res.json(await postSslcommerzPayout(
      getBusinessId(req), positiveInt(req.params.id, 2_147_483_647), parsed.data.bankAccountId, req.user!.id,
    ));
  } catch (error) {
    return sendSafeError(res, error, "Unable to post the SSLCommerz payout.");
  }
}

export function template(req: Request, res: Response) {
  const kind = importKind.safeParse(req.params.kind);
  if (!kind.success) return res.sendStatus(404);
  const rows = kind.data === "settlement" ? [
    SETTLEMENT_HEADERS.join(","),
    "PAYOUT-001,payment,BANK-TXN-001,1000.00,15.00,BDT",
    "PAYOUT-001,refund,REFUND-001,100.00,0.00,BDT",
    "PAYOUT-001,fee,FEE-001,0.00,5.00,BDT",
  ] : [
    DEPOSIT_HEADERS.join(","),
    "PAYOUT-001,DEPOSIT-001,880.00,2026-12-08,BDT",
  ];
  return res.attachment(`sslcommerz-${kind.data}-template.csv`).type("text/csv").send(rows.join("\r\n") + "\r\n");
}
