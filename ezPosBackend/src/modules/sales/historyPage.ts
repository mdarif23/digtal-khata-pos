import { z } from "zod";

export const historyPage = z.object({
  page: z.string().regex(/^[1-9]\d{0,6}$/).transform(Number).default(1),
  pageSize: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.number().max(100)),
  search: z.string().trim().max(180).default(""),
  from: z.string().datetime().optional(),
  until: z.string().datetime().optional(),
  refund: z.enum(["all", "completed", "partial", "refunded"]).default("all"),
}).refine(q => !q.from || !q.until || Date.parse(q.from) < Date.parse(q.until));
export type HistoryPage = z.infer<typeof historyPage>;
