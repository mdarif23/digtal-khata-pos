import axios from "axios";
import api from "@/api/axios";
import type { BusinessMode } from "@/auth/sessionStore";

export interface BusinessOperationsSummary {
  channels: ChannelAccess;
  mode: BusinessMode;
  subscription: {
    status: string;
    accessMode: string;
    trial: boolean;
  };
  counts: {
    activeLocations: number;
    activeRegisters: number;
    connectedChannels: number;
    hostedStorefronts: number;
    activeStaff: number;
    products: number;
  };
  readiness: {
    stockSourceReady: boolean;
    registerReady: boolean;
    onlineChannelConnected: boolean;
    hostedStorefrontCreated: boolean;
    catalogReady: boolean;
  };
}

/** Best-effort human-readable message from an axios error. */
export function apiErrorMessage(err: unknown, fallback: string): string {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data as { message?: string } | undefined;
    if (data?.message) return data.message;
  }
  return fallback;
}

export async function fetchBusinessOperations(
  businessId: number,
): Promise<BusinessOperationsSummary> {
  const { data } = await api.get<{
    success: boolean;
    operations: BusinessOperationsSummary;
  }>(`/businesses/${businessId}/operations`);
  return data.operations;
}

export type ModeChange = {mode:BusinessMode;revision:string;devicesSynced:boolean};
export async function changeBusinessMode(
  businessId: number,
  input: ModeChange,
): Promise<void> {
  await api.patch(`/businesses/${businessId}/mode`, input);
}

export type AccessReason = "permission" | "subscription" | "mode" | "plan" | "limit" | "location" | "paused" | null;
export interface ChannelAccess {
  businessId:number;
  verifiedAt:string;
  plan:string|null;
  canReview:boolean;
  manageWoo:boolean;
  manageKeys:boolean;
  quotas:Record<"woo"|"hosted"|"webhooks",{used:number;max:number|null}>;
  blocked:Record<"mode"|"woo"|"keys"|"hosted"|"webhooks"|"sync",AccessReason>;
  sources:{id:number;name:string;type:string;isDefault:boolean}[];
  impact:{
    mode:BusinessMode;name:string;revision:string;lastApiUse:string|null;
    stores:{id:number;name:string;status:string}[];
    hosted:{id:number;name:string;status:string}[];
    keys:number;hooks:number;shifts:number;carts:number;allocations:number;conflicts:number;
    terminals:number;orders:number;holds:number;unpaid:number;sources:number;registers:number;
  };
}
