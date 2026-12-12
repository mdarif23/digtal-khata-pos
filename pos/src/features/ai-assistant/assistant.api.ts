import { isAxiosError } from "axios";
import api from "@/api/axios";

export type ResolvedScope = { kind: "business" } | { kind: "locations"; ids: number[] };
export type ScopeSelection = ResolvedScope | { kind: "current" } | { kind: "assigned" };
export type Period = { from: string; to: string };
export type ReportValues = Record<string, string | number>;
export type Measure = { status: "available"; values: ReportValues; rowCount?: number; facts?: Record<string, string>;
  rows?: { id: number; label: string; values: ReportValues; facts?: Record<string, string> }[] } |
  { status: "unavailable"; reason: string };
export type Evidence = {
  metric: string;
  version: number;
  report: string;
  basis: string;
  scope: ResolvedScope;
  currency: string;
  timezone: string;
  asOf: string;
  period: Period | null;
  comparisonPeriod: Period | null;
  current: Measure;
  comparison: Measure | null;
};
export type AssistantNote = { kind: "explanation" | "recommendation"; text: string;
  evidence: { result: number; period: "current" | "comparison"; field: string; rowId?: number }[] };
export type DraftKind = "purchase" | "transfer" | "price" | "communication";
export type AssistantAnswer = { requestId: string; scope: ResolvedScope; results: Evidence[]; message: string; notes?: AssistantNote[];
  help?: { href: string; title: string; steps: string[]; version: number }; scenarioSalesChange?: number; draftKind?: DraftKind };
export type AvailableTurn = { id: number; createdAt: string; restricted: false; question: string; answer: AssistantAnswer };
export type ChatTurn = AvailableTurn | { id: number; createdAt: string; restricted: true };
export type Chat = { id: string; title: string; updatedAt: string };
export type ChatList = { chats: Chat[]; hasMore: boolean };
export type ChatPage = { chat: Chat; before: number | null; turns: ChatTurn[] };
export type AssistantUsage = { requests: { used: number; limit: number }; tokens: { used: number; limit: number }; resetsAt: string };

type Envelope<T> = { success: true; data: T };
const root = "/ai/conversations";

export const assistantApi = {
  async exportReport(chatId: string, turnId: number, format: "csv" | "xlsx") {
    const { data } = await api.get<Blob>(`${root}/${chatId}/turns/${turnId}/export.${format}`, { responseType: "blob" });
    const url = URL.createObjectURL(data);
    const link = document.createElement("a");
    link.href = url;
    link.download = `ezpos-assistant-report.${format}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  async usage(signal: AbortSignal) {
    return (await api.get<Envelope<AssistantUsage>>("/ai/usage", { signal })).data.data;
  },
  async chats(page: number, search: string, signal: AbortSignal) {
    return (await api.get<Envelope<ChatList>>(root, { params: { page, search }, signal })).data.data;
  },
  async chat(id: string, before: number | null, signal: AbortSignal) {
    return (await api.get<Envelope<ChatPage>>(`${root}/${id}`, { params: { before }, signal })).data.data;
  },
  async create(title: string, signal?: AbortSignal) {
    return (await api.post<Envelope<Chat>>(root, { title }, signal ? { signal } : {})).data.data;
  },
  async rename(id: string, title: string) {
    return (await api.patch<Envelope<Chat>>(`${root}/${id}`, { title })).data.data;
  },
  async remove(id: string) {
    await api.delete(`${root}/${id}`);
  },
  async ask(conversationId: string, question: string, scope: ScopeSelection, signal: AbortSignal) {
    const requestId = crypto.randomUUID();
    return (await api.post<Envelope<AssistantAnswer & { turn: AvailableTurn }>>("/ai/ask",
      { conversationId, requestId, question, scope }, { signal })).data.data;
  },
};

export function assistantDisabled(error: unknown) {
  return isAxiosError(error) && error.response?.status === 403;
}

export function assistantError(error: unknown, fallback: string) {
  if (!isAxiosError<{ code?: string; message?: string }>(error)) return fallback;
  const code = error.response?.data.code;
  if (code === "AI_MONTHLY_LIMIT") return "This business has reached its monthly assistant allowance.";
  if (code === "AI_RATE_LIMIT") return "Too many questions in the past minute. Try again shortly.";
  if (code === "AI_CONCURRENCY_LIMIT") return "Other assistant requests are running for this business. Try again when one finishes.";
  if (code === "AI_ACCESS_DENIED") return "The assistant is unavailable for this business or account.";
  if (error.response?.status === 403) return "You no longer have access to this scope.";
  if (error.response?.status === 404) return "This chat is no longer available.";
  if (error.response?.status === 400) return error.response.data.message ?? fallback;
  return fallback;
}
