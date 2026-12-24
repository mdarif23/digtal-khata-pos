import api from "@/api/axios";

export type Availability = "unknown" | "available" | "unavailable" | "discontinued";
export type PreferenceScope = "business" | "product" | "variant";
export type CatalogVariant = { variantId: number; productName: string; sku: string };
export type SupplierOfferInput = {
  uomConversionId: number | null;
  minimumQuantity: number | null;
  orderIncrement: number | null;
  quotedPrice: number | null;
  quotedOn: string | null;
  validThrough: string | null;
  priceTiers?: { minimumQuantity: number; unitPrice: number }[];
};
export type CatalogEntryInput = {
  supplierCode: string | null;
  supplierName: string | null;
  supplierBarcode: string | null;
  availability: Availability;
  availabilityCheckedOn: string | null;
  leadTimeDays: number | null;
  notes: string | null;
  offers: SupplierOfferInput[];
};
export type CatalogEntry = Omit<CatalogEntryInput, "offers"> & CatalogVariant & {
  id: number;
  productId: number;
  offers: (SupplierOfferInput & { unitName: string; conversionFactor: number; currency: string })[];
};
export type SupplierTerms = {
  paymentTermDays: number | null;
  standardDeliveryFee: number | null;
  freeDeliveryMinimum: number | null;
  advancePaymentPercent: number | null;
  returnPolicy: string | null;
};
export type CatalogResponse = {
  entries: CatalogEntry[];
  terms: (SupplierTerms & { currency: string }) | null;
  currency: string;
  hasNextPage: boolean;
  servesCurrentLocation: boolean;
  preferences: { productId: number | null; variantId: number | null; locationId: number | null }[];
};

const path = (supplierId: number) => `/procurement/suppliers/${supplierId}`;

export async function fetchSupplierCatalog(supplierId: number, page: number) {
  return (await api.get<{ data: CatalogResponse }>(`${path(supplierId)}/products`, { params: { page } })).data.data;
}

export async function findCatalogVariants(search: string, activeOnly?: boolean) {
  return (await api.get<{ data: CatalogVariant[] }>("/procurement/catalog/variants", { params: { search, activeOnly } })).data.data;
}

export async function saveSupplierProduct(supplierId: number, variantId: number, input: CatalogEntryInput, creating: boolean) {
  await api.request({ method: creating ? "POST" : "PUT", url: `${path(supplierId)}/products/${variantId}`, data: input });
}

export async function putSupplierTerms(supplierId: number, input: SupplierTerms & { servesCurrentLocation: boolean }) {
  await api.put(`${path(supplierId)}/commercial-terms`, input);
}

export async function putSupplierPreference(supplierId: number, input: {
  scope: PreferenceScope; targetId: number | null; atLocation: boolean; preferred: boolean;
}) {
  await api.put(`${path(supplierId)}/preference`, input);
}
