import { decimalToMinor, formatMinor } from "../../utils/money.js";

export type FinancingInstallment = { date: string; principal: string; interest: string };
const min = (amount: bigint, available: bigint) => amount < available ? amount : available;

export function reconcileFinancing(installments: FinancingInstallment[], postedPrincipal: string, postedInterest: string, asOf: string) {
  let principal = decimalToMinor(postedPrincipal);
  let interest = decimalToMinor(postedInterest);
  return installments.map((row) => {
    const scheduledPrincipal = decimalToMinor(row.principal);
    const scheduledInterest = decimalToMinor(row.interest);
    const appliedPrincipal = min(scheduledPrincipal, principal);
    const appliedInterest = min(scheduledInterest, interest);
    principal -= appliedPrincipal;
    interest -= appliedInterest;
    const principalDue = scheduledPrincipal - appliedPrincipal;
    const interestDue = scheduledInterest - appliedInterest;
    const total = scheduledPrincipal + scheduledInterest;
    const remaining = principalDue + interestDue;
    return { ...row, total: formatMinor(total), principalDue: formatMinor(principalDue), interestDue: formatMinor(interestDue), remaining: formatMinor(remaining),
      status: remaining === 0n ? "settled" as const : row.date < asOf ? "overdue" as const : remaining < total ? "partial" as const : "scheduled" as const };
  });
}
