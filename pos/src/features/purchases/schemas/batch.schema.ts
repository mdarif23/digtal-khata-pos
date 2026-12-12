import z from "zod";

const isoDate = z.iso.date();
const typedDate = z.string().trim().refine(
  (value) => value === "" || isoDate.safeParse(value).success,
  "Enter a valid date in YYYY-MM-DD format.",
);

export function createBatchSchema(requirements: { manufacture: boolean; expiry: boolean }) {
  return z
    .object({
      batchNumber: z.string().trim().min(1, "Batch number is required.").max(100),
      quantity: z.coerce.number<string | number>().min(1, "Quantity must be at least 1."),
      manufacturedDate: typedDate,
      expiryDate: typedDate,
      manufacturerName: z.string().trim().max(160).default(""),
      manufacturerLotNumber: z.string().trim().max(100).default(""),
    })
    .superRefine(({ manufacturedDate, expiryDate, manufacturerName, manufacturerLotNumber }, ctx) => {
      if (manufacturerName && !manufacturerLotNumber) {
        ctx.addIssue({ code: "custom", path: ["manufacturerLotNumber"], message: "Enter the lot number printed by the manufacturer." });
      }
      if (manufacturerLotNumber && !manufacturerName) {
        ctx.addIssue({ code: "custom", path: ["manufacturerName"], message: "Enter the manufacturer shown on the label." });
      }
      if (requirements.manufacture && !manufacturedDate) {
        ctx.addIssue({ code: "custom", path: ["manufacturedDate"], message: "Manufacture date is required." });
      }
      if (requirements.expiry && !expiryDate) {
        ctx.addIssue({ code: "custom", path: ["expiryDate"], message: "Expiry date is required." });
      }
      if (manufacturedDate && expiryDate && expiryDate < manufacturedDate) {
        ctx.addIssue({
          code: "custom",
          path: ["expiryDate"],
          message: "Expiry date cannot be before the manufacture date.",
        });
      }
    })
    .transform(({ manufacturerName, manufacturerLotNumber, ...batch }) => ({
      ...batch,
      manufacturedDate: batch.manufacturedDate ? new Date(batch.manufacturedDate) : null,
      expiryDate: batch.expiryDate ? new Date(batch.expiryDate) : null,
      ...(manufacturerName && manufacturerLotNumber
        ? { manufacturerLot: { manufacturer: manufacturerName, lotNumber: manufacturerLotNumber } }
        : {}),
    }));
}

export type BatchSchemaTypeInput = z.input<ReturnType<typeof createBatchSchema>>;
export type BatchSchemaTypeOutput = z.output<ReturnType<typeof createBatchSchema>>;
