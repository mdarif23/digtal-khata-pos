import { z } from "zod";

const monetaryThreshold = z.number().positive().max(99_999_999);
const tolerance = z.number().min(0).max(99_999_999);
export const financialLossPolicySchema = z.strictObject({
  supplierPaymentApprovalAmount: monetaryThreshold.optional(),
  requireSupplierReference: z.boolean().optional(),
  purchasePriceVariancePercent: z.number().positive().max(1000).optional(),
  expenseApprovalAmount: monetaryThreshold.optional(),
  expenseDocumentationAmount: monetaryThreshold.optional(),
  cashExpenseApproval: z.boolean().optional(),
  expenseCategoryIds: z.array(z.number().int().positive()).max(100).optional(),
  creditOverrideEnabled: z.boolean().optional(),
  creditOverdueDays: z.number().int().min(1).max(365).optional(),
  invoiceMatching: z.strictObject({
    quantity: tolerance.optional(), unitPrice: tolerance.optional(), tax: tolerance.optional(),
    freight: tolerance.optional(), total: tolerance.optional(),
  }).optional(),
  requireReviewedInvoice: z.boolean().optional(),
});
export type FinancialLossPolicy = z.infer<typeof financialLossPolicySchema>;
