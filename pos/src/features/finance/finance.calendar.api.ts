import api from "@/api/axios";

export const calendarLabels = {
  receivable: "Receivables",
  payable: "Supplier payables",
  commitment: "Purchase commitments",
  recurring_expense: "Recurring expenses",
  payroll: "Payroll",
  settlement: "Settlements",
  financing: "Loan installments",
} as const;

export type CalendarKind = keyof typeof calendarLabels;
export type CalendarEvent = {
  id: string;
  kind: CalendarKind;
  sourceId: number;
  reference: string;
  title: string;
  dueDate: string | null;
  locationId: number | null;
  paymentAccountId: number | null;
  currency: string;
  total: string;
  applied: string;
  remaining: string;
  direction: "in" | "out";
  status: "open" | "partial" | "settled" | "cancelled" | "planned" | "review" | "reversed";
  confidence: "confirmed" | "estimated" | "review";
  source: "sale" | "purchase" | "expense" | "template" | "payroll" | "sslcommerz" | "steadfast" | "loan";
  overdue: boolean;
  note?: string;
};
export interface FinancialCalendar {
  today: string;
  range: { from: string; to: string };
  locations: { id: number; name: string }[];
  accounts: { id: number; name: string }[];
  showSettlements: boolean;
  showPayroll: boolean;
  canOpenPayroll: boolean;
  dated: CalendarEvent[];
  undated: CalendarEvent[];
  earlier: CalendarEvent[];
  counts: Record<"dated" | "undated" | "earlier", number>;
  editable: { receivable: boolean; payroll: boolean; settlement: boolean; recurrence: boolean };
}

export async function getCalendar(params: { from?: string; to?: string; kind?: string; locationId?: string; paymentAccountId?: string }) {
  return (await api.get<FinancialCalendar>("/finance/calendar", { params })).data;
}

export async function updateCalendarDate(event: CalendarEvent, dueDate: string | null, evidence: string) {
  await api.patch(`/finance/calendar/${event.kind}/${event.sourceId}/due-date`, { dueDate, evidence });
}

export async function linkCalendarExpense(event: CalendarEvent, expenseId: number) {
  await api.post(`/finance/calendar/recurring-expense/${event.sourceId}/reconcile`, { expenseId, occurrence: event.dueDate });
}
