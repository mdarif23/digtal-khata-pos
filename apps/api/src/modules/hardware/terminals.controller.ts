import type { Request, Response } from "express";
import { getBusinessId } from "../../middleware/business.js";
import { getAssignedLocationScope, getLocationId } from "../../middleware/location.js";
import { callerHasPermission } from "../../middleware/permissions.js";
import { sendSafeError } from "../../utils/safeError.js";
import { BadRequestError } from "../../utils/handleError.js";
import {
  createTerminal,
  deleteTerminal,
  getTerminal,
  listTerminalCommands,
  listTerminals,
  mintPairingCode,
  rotateTerminalSecret,
  updateTerminal,
} from "./terminals.service.js";
import { getTerminalId } from "../../middleware/terminalContext.js";
import {pool as drawerPool} from "../../db/schema/index.js";
import {z as drawerSchema} from "zod";
import { createCommand, getCommandStatus } from "./commands.service.js";

function terminalIdParam(req: Request): number {
  const id = Number(req.params.terminalId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new BadRequestError("Invalid terminal ID.");
  }
  return id;
}

function commandIdParam(req: Request): number {
  const id = Number(req.params.commandId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new BadRequestError("Invalid command ID.");
  }
  return id;
}

export async function getTerminals(req: Request, res: Response) {
  try {
    const data = await listTerminals(getBusinessId(req), getLocationId(req));
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to load terminals.");
  }
}

export async function getTerminalDetail(req: Request, res: Response) {
  try {
    const data = await getTerminal(getBusinessId(req), terminalIdParam(req), await getAssignedLocationScope(req));
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to load the terminal.");
  }
}

export async function patchTerminal(req: Request, res: Response) {
  try {
    const input: {
      name?: string;
      status?: "active" | "inactive";
      locationId?: number;
    } = {};
    if (typeof req.body?.name === "string" && req.body.name.trim() !== "") {
      input.name = req.body.name.trim().slice(0, 100);
    }
    if (req.body?.status === "active" || req.body?.status === "inactive") {
      input.status = req.body.status;
    }
    if (req.body?.locationId !== undefined) {
      const locationId = Number(req.body.locationId);
      if (!Number.isInteger(locationId) || locationId <= 0) {
        throw new BadRequestError("Invalid location ID.");
      }
      input.locationId = locationId;
    }
    if (Object.keys(input).length === 0) {
      throw new BadRequestError("Nothing to update.");
    }
    const data = await updateTerminal(
      getBusinessId(req),
      terminalIdParam(req),
      await getAssignedLocationScope(req),
      input,
      req.user?.id ?? null,
    );
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to update the terminal.");
  }
}

export async function deleteTerminalHandler(req: Request, res: Response) {
  try {
    const data = await deleteTerminal(
      getBusinessId(req),
      terminalIdParam(req),
      await getAssignedLocationScope(req),
      req.user?.id ?? null,
    );
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to delete the terminal.");
  }
}

/** Mints a one-time pairing code for the caller's location. */
export async function postPairingCode(req: Request, res: Response) {
  try {
    const issued = await mintPairingCode(
      getBusinessId(req),
      getLocationId(req),
      req.user?.id ?? 0,
    );
    return res.status(201).json({ success: true, data: issued });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to mint a pairing code.");
  }
}

/**
 * Registers a terminal by name — the hardware-less path for offline
 * selling (1-PC shops, printer-only counters). The bridge attaches later
 * through a per-terminal pairing code when drawer hardware exists.
 */
export async function postCreateTerminal(req: Request, res: Response) {
  try {
    const rawName = typeof req.body?.name === "string" ? req.body.name : "";
    if (rawName.trim() === "") {
      throw new BadRequestError("A terminal name is required.");
    }
    const terminal = await createTerminal(
      getBusinessId(req),
      getLocationId(req),
      rawName,
      req.user?.id ?? null,
    );
    return res.status(201).json({ success: true, data: terminal });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to create the terminal.");
  }
}

/** Mints a one-time code that attaches the bridge to an EXISTING terminal. */
export async function postTerminalPairingCode(req: Request, res: Response) {
  try {
    const issued = await mintPairingCode(
      getBusinessId(req),
      getLocationId(req),
      req.user?.id ?? 0,
      terminalIdParam(req),
    );
    return res.status(201).json({ success: true, data: issued });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to mint a pairing code.");
  }
}

export async function postRotateSecret(req: Request, res: Response) {
  try {
    const data = await rotateTerminalSecret(
      getBusinessId(req),
      terminalIdParam(req),
      await getAssignedLocationScope(req),
      req.user?.id ?? null,
    );
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to rotate the terminal secret.");
  }
}

export async function getTerminalCommands(req: Request, res: Response) {
  try {
    const data = await listTerminalCommands(
      getBusinessId(req),
      terminalIdParam(req),
      await getAssignedLocationScope(req),
    );
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to load command history.");
  }
}

/**
 * Authors a drawer-open command against a paired terminal at the caller's
 * location. Permission depends on the request: a sale-linked kick needs
 * cash_drawer.open; a no-sale kick needs the stronger
 * cash_drawer.open_without_sale.
 */
export async function postHardwareCommand(req: Request, res: Response) {
  try {
    const terminalId = Number(req.body?.terminalId);
    if (!Number.isInteger(terminalId) || terminalId <= 0) {
      throw new BadRequestError("A valid terminalId is required.");
    }
    const type = req.body?.type;
    if (type !== "drawer_open") {
      throw new BadRequestError("Unsupported command type.");
    }
    const saleId =
      req.body?.saleId === undefined || req.body?.saleId === null
        ? null
        : Number(req.body.saleId);
    if (saleId !== null && (!Number.isInteger(saleId) || saleId <= 0)) {
      throw new BadRequestError("Invalid saleId.");
    }
    const requiredPermission =
      saleId !== null ? "cash_drawer.open" : "cash_drawer.open_without_sale";
    if (!callerHasPermission(req, requiredPermission)) {
      return res.status(403).json({
        success: false,
        message: `This action requires the ${requiredPermission} permission.`,
      });
    }
    const reason =
      typeof req.body?.reason === "string" ? req.body.reason : null;
    const requestId=drawerSchema.uuid().optional().parse(req.body.requestId);
    if(reason && reason.length>200) throw new BadRequestError("Use a shorter reason.");
    if(saleId===null && process.env.EZPOS_DRAWER_SECOND_APPROVER==="true"){
      const text=reason?.trim();
      if(!requestId || !text || text.length<4 || text==="manual" || (getTerminalId(req) && getTerminalId(req)!==terminalId))
        return res.status(400).json({message:"Check the request ID, reason and assigned drawer."});
      const args=[requestId,getBusinessId(req),getLocationId(req),terminalId,req.user!.id,text];
      await drawerPool.query(`INSERT INTO drawer_approvals(request_id,business_id,location_id,terminal_id,requester_id,reason)
        SELECT $1,$2,$3,$4,$5,$6 FROM pos_terminals WHERE business_id=$2 AND location_id=$3 AND id=$4
        AND status='active' AND NOT is_sync_agent AND secret_hash IS NOT NULL ON CONFLICT DO NOTHING`,args);
      const {rows:[pending]}=await drawerPool.query(`SELECT approver_id,expires_at FROM drawer_approvals
        WHERE request_id=$1 AND business_id=$2 AND location_id=$3 AND terminal_id=$4 AND requester_id=$5 AND reason=$6
        AND (expires_at>now() OR consumed_at IS NOT NULL)`,args);
      if(!pending)return res.status(409).json({message:"Check the original request or expiry."});
      if(!pending.approver_id)return res.status(202).json({data:{approvalRequired:true,requestId,expiresAt:pending.expires_at}});
    }
    const data = await createCommand({
      ...(requestId && {requestId}),counterId:getTerminalId(req),
      businessId: getBusinessId(req),
      requesterId: req.user?.id ?? null,
      terminalId,
      locationId: getLocationId(req),
      type: "drawer_open",
      saleId,
      reason,
    });
    return res.status(201).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to create the hardware command.");
  }
}

export async function pendingApprovals(req:Request,res:Response){
  try{
    const {rows}=await drawerPool.query(`SELECT a.request_id,a.terminal_id,a.reason,a.expires_at,a.requester_id,t.name
      FROM drawer_approvals a JOIN pos_terminals t ON a.terminal_id=t.id AND a.location_id=t.location_id
      AND a.business_id=t.business_id WHERE a.business_id=$1 AND a.location_id=$2 AND a.requester_id<>$3
      AND a.expires_at>now() AND a.approver_id IS NULL AND t.status='active' ORDER BY a.expires_at LIMIT 30`,
      [getBusinessId(req),getLocationId(req),req.user!.id]);
    return res.set("Cache-Control","no-store").json({data:rows});
  }catch(error){return sendSafeError(res,error,"Unavailable approval history.");}
}

export async function approveDrawer(req:Request,res:Response){
  try{
    const key=drawerSchema.uuid().safeParse(req.body?.requestId);
    if(!key.success || !callerHasPermission(req,"pos_terminal.manage") || process.env.EZPOS_DRAWER_SECOND_APPROVER!=="true")
      return res.status(403).json({message:"Manager approval unavailable."});
    const updated=await drawerPool.query(`UPDATE drawer_approvals SET approver_id=$1,approved_at=clock_timestamp()
      WHERE requester_id<>$1 AND business_id=$2 AND location_id=$3 AND request_id=$4 AND approver_id IS NULL
      AND consumed_at IS NULL AND expires_at>clock_timestamp()`,[req.user!.id,getBusinessId(req),getLocationId(req),key.data]);
    if(!updated.rowCount)return res.status(409).json({message:"Check requester, destination and expiry."});
    return res.json({data:{approved:true}});
  }catch(error){return sendSafeError(res,error,"Could not approve drawer.");}
}

export async function observeDrawer(req:Request,res:Response){
  try{
    const input=drawerSchema.strictObject({commandId:drawerSchema.number().int().positive(),opened:drawerSchema.boolean()}).safeParse(req.body);
    if(!input.success)return res.status(400).json({message:"Check the observed result."});
    const result=await drawerPool.query(`INSERT INTO drawer_observations(command_id,observer_id,opened)
      SELECT h.id,$1,$2 FROM hardware_commands h JOIN drawer_requests r ON h.id=r.command_id
      WHERE h.business_id=$3 AND r.business_id=$3 AND r.location_id=$4 AND h.id=$5 AND r.requester_id=$1
      AND h.status IN ('completed','unknown_outcome') AND h.created_at>now()-interval '2 minutes'
      ON CONFLICT DO NOTHING`,[req.user!.id,input.data.opened,getBusinessId(req),getLocationId(req),input.data.commandId]);
    if(!result.rowCount)return res.status(409).json({message:"Check command and observation history."});
    return res.json({data:{recorded:true}});
  }catch(error){return sendSafeError(res,error,"Observation could not be recorded.");}
}

/** POS-side polling: what happened to the drawer command? */
export async function findHardwareRequest(req:Request,res:Response){
  try{
    const key=drawerSchema.uuid().safeParse(req.params.requestId);
    if(!key.success) return res.status(400).json({message:"Invalid request ID."});
    const {rows:[saved]}=await drawerPool.query(`SELECT command_id FROM drawer_requests WHERE business_id=$1
      AND location_id=$2 AND requester_id=$3 AND request_id=$4`,[getBusinessId(req),getLocationId(req),req.user!.id,key.data]);
    if(!saved) return res.status(404).json({message:"No matching drawer request."});
    return res.set("Cache-Control","no-store").json({data:await getCommandStatus(getBusinessId(req),saved.command_id,await getAssignedLocationScope(req))});
  }catch(error){return sendSafeError(res,error,"Unable to look up drawer request.");}
}

export async function getHardwareCommandStatus(req: Request, res: Response) {
  try {
    const data = await getCommandStatus(
      getBusinessId(req),
      commandIdParam(req),
      await getAssignedLocationScope(req),
    );
    return res.status(200).json({ success: true, data });
  } catch (err: unknown) {
    return sendSafeError(res, err, "Unable to load the command status.");
  }
}
