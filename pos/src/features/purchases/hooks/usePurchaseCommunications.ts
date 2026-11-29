import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  confirmWhatsAppSentApi,
  getPurchaseCommunicationsApi,
  markWhatsAppOpenedApi,
  prepareWhatsAppApi,
  type PreparedWhatsAppCommunication,
} from "../purchaseComms.api.js";

/** Query keys for the purchase communication history (Phase P2). */
export const purchaseCommsKeys = {
  all: ["purchases", "communications"] as const,
  list: (purchaseId: number) => ["purchases", "communications", purchaseId] as const,
};

/** Bounded communication history for the drawer timeline (latest first). */
export function usePurchaseCommunications(purchaseId: number | null, limit = 20) {
  return useQuery({
    queryKey: purchaseCommsKeys.list(purchaseId ?? 0),
    queryFn: () => getPurchaseCommunicationsApi(purchaseId!, limit),
    enabled: purchaseId !== null,
    staleTime: 15_000,
  });
}

function useInvalidateCommunications() {
  const queryClient = useQueryClient();
  return (purchaseId: number) => {
    void queryClient.invalidateQueries({
      queryKey: purchaseCommsKeys.list(purchaseId),
    });
  };
}

/**
 * Records the prepared WhatsApp message (the user is about to open
 * wa.me). Errors surface through the caller's error handler — the dialog
 * keeps the edited text so nothing the user typed is lost.
 */
export function usePrepareWhatsApp(purchaseId: number) {
  const invalidate = useInvalidateCommunications();
  return useMutation({
    mutationFn: (input: { message: string; useWhatsAppNumber?: boolean }) =>
      prepareWhatsAppApi(purchaseId, input),
    onSuccess: () => invalidate(purchaseId),
  });
}

/** prepared → opened (fire-and-forget after window.open — best effort). */
export function useMarkWhatsAppOpened(purchaseId: number) {
  const invalidate = useInvalidateCommunications();
  return useMutation({
    mutationFn: (communicationId: number) =>
      markWhatsAppOpenedApi(purchaseId, communicationId),
    onSettled: () => invalidate(purchaseId),
  });
}

/** The user attests the message left the device (still not delivery). */
export function useConfirmWhatsAppSent(purchaseId: number) {
  const invalidate = useInvalidateCommunications();
  return useMutation({
    mutationFn: (communicationId: number) =>
      confirmWhatsAppSentApi(purchaseId, communicationId),
    onSuccess: () => invalidate(purchaseId),
  });
}

export type { PreparedWhatsAppCommunication };
