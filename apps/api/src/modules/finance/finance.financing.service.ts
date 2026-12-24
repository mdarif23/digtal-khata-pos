import { and, eq, inArray, sql } from "drizzle-orm";
import { businesses } from "../../db/schema/businesses.js";
import { businessLoans } from "../../db/schema/financeAssetsLoans.js";
import { db } from "../../db/schema/index.js";
import { loanFinancingSchedules as schedules } from "../../db/schema/loanFinancingSchedules.js";
import { recordAuditInTx, type Tx } from "../../services/audit.js";
import { todayForBusiness } from "../../services/ledger.js";
import { BadRequestError, ConflictError, NotFoundError } from "../../utils/handleError.js";
import { decimalToMinor, formatMinor } from "../../utils/money.js";
import { reconcileFinancing, type FinancingInstallment } from "./finance.financing.calculations.js";
import { lockFinancialRequest } from "./financialLossPolicy.js";

type Terms = { revision: number; reference: string; installments: FinancingInstallment[] };

export function readFinancingPortfolio(executor: Tx, businessId: number, through: string, asOf: string) {
  return executor.execute<{
    id: number; lenderName: string; principal: string; loanDate: string; dueDate: string | null; status: string;
    terms: Terms | null; repaidPrincipal: string; repaidInterest: string; effectiveLoan: boolean;
  }>(sql`
    WITH eligible_repayments AS (
      SELECT r.loan_id, sum(r.principal_amount) AS principal, sum(r.interest_amount) AS interest
      FROM loan_repayments r
      JOIN journal_entries j ON j.business_id=r.business_id AND j.id=r.journal_entry_id
      WHERE r.business_id=${businessId} AND j.source_type='loan_repayment' AND j.source_id=r.id
        AND j.status IN ('posted','reversed') AND j.entry_date<=${through}::date
        AND NOT EXISTS (SELECT 1 FROM journal_entries rev WHERE rev.business_id=j.business_id AND rev.reversal_of_entry_id=j.id
          AND rev.status IN ('posted','reversed') AND rev.entry_date<=${through}::date)
      GROUP BY r.loan_id
    )
    SELECT l.id,l.lender_name AS "lenderName",l.principal::text,l.loan_date::text AS "loanDate",l.due_date::text AS "dueDate",l.status,
      CASE WHEN s.loan_id IS NOT NULL THEN jsonb_build_object('revision',s.revision,'reference',s.reference,'installments',s.installments) END AS terms,
      coalesce(r.principal,0)::text AS "repaidPrincipal",coalesce(r.interest,0)::text AS "repaidInterest",
      (j.id IS NOT NULL AND j.status IN ('posted','reversed') AND j.entry_date<=${through}::date AND NOT EXISTS (
        SELECT 1 FROM journal_entries rev WHERE rev.business_id=j.business_id AND rev.reversal_of_entry_id=j.id
          AND rev.status IN ('posted','reversed') AND rev.entry_date<=${through}::date)) AS "effectiveLoan"
    FROM business_loans l
    LEFT JOIN journal_entries j ON j.business_id=l.business_id AND j.id=l.journal_entry_id AND j.source_type='loan' AND j.source_id=l.id
    LEFT JOIN eligible_repayments r ON r.loan_id=l.id
    LEFT JOIN loan_financing_schedules s ON s.business_id=l.business_id AND s.loan_id=l.id
    WHERE l.business_id=${businessId} ORDER BY l.loan_date DESC,l.id DESC
  `).then(({ rows }) => rows.map(({ terms, ...row }) => {
    const principal = decimalToMinor(row.principal) - decimalToMinor(row.repaidPrincipal);
    const effective = row.effectiveLoan && row.status !== "written_off" && principal >= 0n;
    return { ...row, revision: terms?.revision ?? 0, reference: terms?.reference ?? null, effective,
      schedule: terms?.installments ?? [],
      principalOutstanding: effective ? formatMinor(principal) : null,
      installments: effective && terms ? reconcileFinancing(terms.installments, row.repaidPrincipal, row.repaidInterest, asOf) : [] };
  }));
}

export function getFinancingSchedules(businessId: number) {
  return db.transaction(async (tx) => {
    const asOf = await todayForBusiness(tx, businessId);
    const [business] = await tx.select({ currency: businesses.currency }).from(businesses).where(eq(businesses.id, businessId));
    if (!business) throw new NotFoundError("Business not found.");
    return { asOf, currency: business.currency, loans: await readFinancingPortfolio(tx, businessId, asOf, asOf) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export function saveFinancingSchedule(businessId: number, loanId: number, actorUserId: number, input: Terms) {
  return db.transaction(async (tx) => {
    await lockFinancialRequest(tx, businessId, "loan-financing-schedule", String(loanId));
    const [loan] = await tx.select().from(businessLoans).where(and(eq(businessLoans.businessId, businessId), eq(businessLoans.id, loanId),
      inArray(businessLoans.status, ["active", "closed"])));
    if (!loan) throw new NotFoundError("Loan not found.");
    const lookup = and(eq(schedules.businessId, businessId), eq(schedules.loanId, loanId));
    const [prior] = await tx.select().from(schedules).where(lookup);
    if ((prior?.revision ?? 0) !== input.revision) throw new ConflictError("The schedule changed. Reload it before saving.");
    const installments = [...input.installments].sort((a, b) => a.date.localeCompare(b.date));
    if (installments.some((row) => row.date < loan.loanDate || (loan.dueDate !== null && row.date > loan.dueDate))) {
      throw new BadRequestError("Installment dates must fall between disbursement and the recorded maturity, when present.");
    }
    if (installments.reduce((sum, row) => sum + decimalToMinor(row.principal), 0n) !== decimalToMinor(loan.principal)) {
      throw new BadRequestError("Scheduled principal must equal the original loan principal.");
    }
    const values = { ...input, installments, revision: input.revision + 1, updatedAt: new Date() };
    await tx.insert(schedules).values({ businessId, loanId, ...values })
      .onConflictDoUpdate({ target: [schedules.businessId, schedules.loanId], set: values });
    await recordAuditInTx(tx, { businessId, actorUserId, action: "finance.loan.schedule_saved", entityType: "business_loan", entityId: loanId,
      beforeState: prior ?? null, afterState: values });
    return values;
  });
}
