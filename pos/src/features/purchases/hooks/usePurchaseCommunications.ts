import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  confirmWhatsAppSentApi,
  getPurchaseCommunicationsApi,
  getSupplierResponsesApi,
  markWhatsAppOpenedApi,
  prepareWhatsAppApi,
  recordSupplierResponseApi,
  resetPoTemplateApi,
  retryPurchaseEmailApi,
  savePoTemplateApi,
  sendPurchaseEmailApi,
  type PreparedWhatsAppCommunication,
  type RecordedSupplierResponse,
  type SentPurchaseEmail,
} from "../purchaseComms.api.js";

/** Query keys for the purchase communication history (Phase P2). */
export const purchaseCommsKeys = {
  all: ["purchases", "communications"] as const,
  list: (purchaseId: number) => ["purchases", "communications", purchaseId] as const,
};

const HISTORY_PAGE_SIZE = 20;

/**
 * Paged communication history for the drawer timeline (latest first).
 * Offset pagination with a "load more" affordance — the server's `total`
 * bounds the pages, so the history is never silently truncated.
 */
export function usePurchaseCommunications(purchaseId: number | null) {
  return useInfiniteQuery({
    queryKey: purchaseCommsKeys.list(purchaseId ?? 0),
    queryFn: ({ pageParam }) =>
      getPurchaseCommunicationsApi(purchaseId!, HISTORY_PAGE_SIZE, pageParam),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      const loaded = allPages.reduce(
        (sum, page) => sum + page.communications.length,
        0,
      );
      return loaded < lastPage.total ? loaded : undefined;
    },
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

/**
 * Sends the PO email with the PDF attached and records the provider's
 * actual result. Errors (including the DUPLICATE_SEND 409) surface to the
 * caller — the dialog keeps the composed email so nothing is lost.
 */
export function useSendPurchaseEmail(purchaseId: number) {
  const invalidate = useInvalidateCommunications();
  return useMutation({
    mutationFn: (input: {
      to: string;
      subject: string;
      message: string;
      confirmDuplicate?: boolean;
    }) => sendPurchaseEmailApi(purchaseId, input),
    onSuccess: () => invalidate(purchaseId),
  });
}

/** Retries a FAILED email as a NEW history record (each attempt separate). */
export function useRetryPurchaseEmail(purchaseId: number) {
  const invalidate = useInvalidateCommunications();
  return useMutation({
    mutationFn: (communicationId: number) =>
      retryPurchaseEmailApi(purchaseId, communicationId),
    onSuccess: () => invalidate(purchaseId),
  });
}

// ---- Phase P5: manual supplier response -------------------------------------

/** Bounded response history (latest first); responses are rare — no pager. */
export function useSupplierResponses(purchaseId: number | null) {
  return useQuery({
    queryKey: ["purchases", "supplier-responses", purchaseId ?? 0],
    queryFn: () => getSupplierResponsesApi(purchaseId!),
    enabled: purchaseId !== null,
    staleTime: 15_000,
  });
}

/**
 * Records a supplier response and refreshes the purchase detail (current
 * status), the response history and the list badges. Never touches
 * receiving — the backend guarantees it.
 */
export function useRecordSupplierResponse(purchaseId: number) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      responseStatus: "accepted" | "rejected" | "changes_requested" | "partially_accepted";
      notes?: string;
      respondedAt?: string;
    }) => recordSupplierResponseApi(purchaseId, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["purchases"] });
    },
  });
}

// ---- Phase P5 follow-up: default PO message ---------------------------------

function useInvalidatePoDrafts() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ["purchases", "whatsapp-draft"] });
    void queryClient.invalidateQueries({ queryKey: ["purchases", "email-draft"] });
  };
}

/** Saves the edited text as the business's default for the channel. */
export function useSavePoTemplate() {
  const invalidate = useInvalidatePoDrafts();
  return useMutation({
    mutationFn: (input: { channel: "whatsapp" | "email"; body: string }) =>
      savePoTemplateApi(input.channel, input.body),
    onSuccess: () => invalidate(),
  });
}

/** Removes the business default — the Bangla built-in takes over. */
export function useResetPoTemplate() {
  const invalidate = useInvalidatePoDrafts();
  return useMutation({
    mutationFn: (channel: "whatsapp" | "email") => resetPoTemplateApi(channel),
    onSuccess: () => invalidate(),
  });
}

export type { PreparedWhatsAppCommunication, SentPurchaseEmail, RecordedSupplierResponse };
