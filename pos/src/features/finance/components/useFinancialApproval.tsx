import { useState } from "react";
import { ManagerApprovalDialog } from "@/features/cashRegisters/components/ManagerApprovalDialog";

export function useFinancialApproval() {
  const [pending, setPending] = useState<{
    opType: string; reviewKey: string; locationId: number | null; label: string; resume: (token: string) => void;
  } | null>(null);

  function requestApproval(error: unknown, label: string, resume: (token: string) => void) {
    const data = (error as { response?: { data?: { code?: string; details?: { opType?: string; reviewKey?: string; locationId?: number | null } } } })?.response?.data;
    if (data?.code !== "FINANCIAL_APPROVAL_REQUIRED" || !data.details?.opType || !data.details.reviewKey) return false;
    setPending({ opType: data.details.opType, reviewKey: data.details.reviewKey, locationId: data.details.locationId ?? null, label, resume });
    return true;
  }

  const approvalDialog = pending && <ManagerApprovalDialog open onOpenChange={(open) => { if (!open) setPending(null); }}
    opType={pending.opType} opLabel={pending.label} payload={{ reviewKey: pending.reviewKey, locationId: pending.locationId }}
    onApproved={(token) => pending.resume(token)} />;

  return { requestApproval, approvalDialog };
}
