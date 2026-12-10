import api from "@/api/axios";

export type ComparisonLine = { variantId: number; quantity: number };
export type ComparisonMethod = "value" | "quantity";
type EstimateOffer = {
  offerId: number;
  unitName: string;
  enteredQuantity: number;
  orderBaseQuantity: number;
  unitPrice: number | null;
  quoteCurrency: string;
  validThrough: string | null;
  tierMinimum: number | null;
  issues: string[];
  notes: string[];
};
type EstimateLine = ComparisonLine & {
  availability: "unknown" | "available" | "unavailable" | "discontinued";
  availabilityCheckedOn: string | null;
  preferred: boolean;
  leadTimeDays: number | null;
  historical: {
    receivedOn: string;
    currency: string | null;
    actualUnitCost: number;
    landedUnitCost: number | null;
    landedStatus: "posted" | "pending" | "batch_only" | "unavailable";
  } | null;
  selectedOfferId: number | null;
  issues: string[];
  offers: EstimateOffer[];
  allocatedCharges: number | null;
  estimatedLandedUnitCost: number | null;
};
type SupplierEstimate = {
  supplierId: number;
  supplierName: string;
  eligible: boolean;
  issues: string[];
  notes: string[];
  merchandise: number | null;
  deliveryFee: number | null;
  estimatedLandedTotal: number | null;
  lines: EstimateLine[];
};

export type SupplierComparison = {
  currency: string;
  method: ComparisonMethod;
  variants: { variantId: number; name: string; sku: string; unit: string | null }[];
  suppliers: SupplierEstimate[];
  lowestEstimatedTotal: number | null;
};

export async function compareSupplierOffers(lines: ComparisonLine[], method: ComparisonMethod) {
  return (await api.post<{ data: SupplierComparison }>("/procurement/supplier-comparison", { lines, method })).data.data;
}
