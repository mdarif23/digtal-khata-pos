import api from "../../api/axios.js";
import type { AxiosRequestConfig } from "axios";
import { activeDrawerConsent } from "../../hardware/deviceManager.js";

/**
 * POS terminal (hardware bridge) API — mirrors the backend Phase 5
 * endpoints. Terminals are location-scoped; the backend resolves the
 * location from the active-location header, so no ids are sent here.
 */

export interface TerminalSummary {
  id: number;
  name: string;
  status: "active" | "inactive";
  /** The location (counter) this terminal is registered at. */
  locationId: number;
  paired: boolean;
  stationEnrolled?: boolean;
  stationRequired?: boolean;
  bridgeId?: string | null;
  deviceInfo: Record<string, unknown> | null;
  lastSeenAt: string | null;
  pairedAt: string | null;
  createdAt: string | null;
}

export interface PairingCodeIssue {
  code: string;
  expiresAt: Date;
  /** Set when the code targets a pre-created terminal (attach mode). */
  terminalId?: number;
}

export interface HardwareCommand {
  id: number;
  terminalId: number;
  type: string;
  status:
    | "pending"
    | "received"
    | "validated"
    | "executing"
    | "completed"
    | "failed"
    | "expired"
    | "unknown_outcome";
  requestedBy: number | null;
  saleId: number | null;
  reason: string | null;
  note: string | null;
  result: Record<string, unknown> | null;
  expiresAt: string;
  claimedAt: string | null;
  settledAt: string | null;
  createdAt: string | null;
}

export async function getTerminalsApi(): Promise<TerminalSummary[]> {
  const res = await api.get<{ success: boolean; data: TerminalSummary[] }>(
    "/terminals",
  );
  return res.data.data;
}

export async function patchTerminalApi(
  terminalId: number,
  input: {
    name?: string;
    status?: "active" | "inactive";
    locationId?: number;
  },
): Promise<TerminalSummary> {
  const res = await api.patch<{ success: boolean; data: TerminalSummary }>(
    `/terminals/${terminalId}`,
    input,
  );
  return res.data.data;
}

export async function deleteTerminalApi(terminalId: number): Promise<void> {
  await api.delete(`/terminals/${terminalId}`);
}

export async function mintPairingCodeApi(
  terminalId?: number,
): Promise<PairingCodeIssue> {
  const res = await api.post<{ success: boolean; data: PairingCodeIssue }>(
    terminalId !== undefined
      ? `/terminals/${terminalId}/pairing-code`
      : "/terminals/pairing-code",
  );
  return res.data.data;
}

/**
 * Registers a terminal by name — the hardware-less path for offline
 * selling (1-PC shops, printer-only counters). The bridge attaches later
 * through a per-terminal pairing code when drawer hardware exists.
 */
export async function createTerminalApi(name: string): Promise<TerminalSummary> {
  const res = await api.post<{ success: boolean; data: TerminalSummary }>(
    "/terminals",
    { name },
  );
  return res.data.data;
}

export async function rotateSecretApi(
  terminalId: number,
): Promise<{ terminalId: number; secret: string }> {
  const res = await api.post<{ success: boolean; data: { terminalId: number; secret: string } }>(
    `/terminals/${terminalId}/rotate-secret`,
  );
  return res.data.data;
}

export async function getTerminalCommandsApi(
  terminalId: number,
): Promise<HardwareCommand[]> {
  const res = await api.get<{ success: boolean; data: HardwareCommand[] }>(
    `/terminals/${terminalId}/commands`,
  );
  return res.data.data;
}

export type WaitingApproval={approvalRequired:true;requestId:string;expiresAt:string};
export async function createDrawerCommandApi(
  terminalId: number,
  saleId?: number,
  reason?: string,
  requestId:string=crypto.randomUUID(),
): Promise<HardwareCommand|WaitingApproval> {
  // Axios may refresh a token between authorization and submission. A
  // cancelled opt-in must stay cancelled across that asynchronous boundary.
  const config: AxiosRequestConfig & { drawerAllowed?: () => boolean } = {};
  if (saleId !== undefined && !window.ezposDesktop) {
    const consent = activeDrawerConsent();
    config.drawerAllowed = () => !!consent && consent.binding.terminalId === terminalId && activeDrawerConsent() === consent;
  }
  const res = await api.post<{ success?: boolean; data: HardwareCommand|WaitingApproval }>(
    "/hardware/commands",
    {
      terminalId,
      type: "drawer_open",requestId,
      ...(saleId !== undefined ? { saleId } : {}),
      ...(reason ? { reason } : {}),
    },
    config,
  );
  return res.data.data;
}

export async function findDrawerRequest(requestId:string){
  return (await api.get<{data:HardwareCommand}>("/hardware/commands/request/"+requestId)).data.data;
}

export async function getCommandStatusApi(
  commandId: number,
): Promise<HardwareCommand> {
  const res = await api.get<{ success: boolean; data: HardwareCommand }>(
    `/hardware/commands/${commandId}`,
  );
  return res.data.data;
}
