import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { buildCertificateHtml } from "../lib/printWarrantyCertificate";
import type { WarrantyCertificateData, WarrantyListRow } from "../types/warranty.types";
import { ClaimCreationDialog } from "./ClaimCreationDialog";
import { WarrantyCertificateDialog } from "./WarrantyCertificateDialog";

const submit = vi.hoisted(() => vi.fn());
vi.mock("../hooks/useWarrantyClaims", () => ({
  useCreateWarrantyClaim: () => ({ mutateAsync: submit, isPending: false }),
}));
vi.mock("../hooks/useWarranties", () => ({
  useWarrantyLookup: () => ({}),
  useWarrantyCertificate: () => ({ data: certificate }),
}));

const snapshot = {
  id: 10, warrantyNumber: "WRN-1", status: "active" as const, provider: "seller",
  warrantyType: "comprehensive", duration: 12, durationUnit: "months",
  startDate: "2026-12-23T18:00:00Z", expiryDate: "2027-12-23T18:00:00Z", quantity: 1, returnedQuantity: 0,
  serialNumber: null, voidReason: null, saleId: 1, customerId: 1, productId: 1,
  variantId: 1, createdAt: "2026-12-24", terms: "Test <terms> & conditions",
};
const facts = {
  productName: "Test product", customerName: "Test customer", customerPhone: null,
  locationName: "Test location", variantOptionLabel: null, invoiceNumber: "INV-1",
};
const row: WarrantyListRow = { ...snapshot, ...facts, storedStatus: "active" };
const certificate: WarrantyCertificateData = {
  warranty: { ...facts, timezone: "Asia/Dhaka", warranty: snapshot, claims: [], customerEmail: null, customerAddress: null, saleDate: null },
  branding: { name: "Test business", tagline: null, phone: null, address: null, email: null,
    website: null, logoUrl: null, vatBin: null },
};

beforeEach(() => { submit.mockReset().mockResolvedValue({ claimNumber: "CLM-1" }); });

it("prefills a claim using the store's calendar day at a timezone boundary", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-12-23T18:01:00Z"));
    const dialog = render(<ClaimCreationDialog open onOpenChange={vi.fn()}
      preselectedWarranty={{ ...row, timezone: "Asia/Dhaka" }} />);
    expect(screen.getByLabelText(/Item received on/)).toHaveValue("2026-12-24");
    dialog.rerender(<ClaimCreationDialog open onOpenChange={vi.fn()}
      preselectedWarranty={{ ...row, timezone: "America/New_York" }} />);
    expect(screen.getByLabelText(/Item received on/)).toHaveValue("2026-12-23");
  } finally {
    vi.useRealTimers();
  }
});

it.each(["2026-12-24", ""])("submits the received day %s and omits an empty value", async (day) => {
  const close = vi.fn();
  render(<ClaimCreationDialog open onOpenChange={close} preselectedWarranty={row} />);
  fireEvent.change(screen.getByLabelText("Reported problem"), { target: { value: "Test only" } });
  fireEvent.change(screen.getByLabelText(/Item received on/), { target: { value: day } });
  fireEvent.click(screen.getByRole("button", { name: "Create claim" }));
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(submit.mock.calls[0]![0]).toStrictEqual({
    warrantyId: 10, claimType: "repair", reportedProblem: "Test only", ...(day && { receivedDate: day }),
  });
});

it("does not offer claim submission on expired coverage", () => {
  render(<ClaimCreationDialog open onOpenChange={vi.fn()} preselectedWarranty={{ ...row, status: "expired" }} />);
  expect(screen.getByRole("button", { name: "Create claim" })).toBeDisabled();
});

it("shows the original terms and product details, and escapes print markup", () => {
  render(<WarrantyCertificateDialog open onOpenChange={vi.fn()} warrantyId={10} />);
  expect(screen.getByText(snapshot.terms)).toBeInTheDocument();
  expect(screen.getByText("24 Dec 2026")).toBeInTheDocument();
  expect(screen.getByText("24 Dec 2027")).toBeInTheDocument();
  expect(screen.getByText(facts.productName)).toBeInTheDocument();
  expect(screen.getByText(facts.customerName)).toBeInTheDocument();
  const html = buildCertificateHtml(certificate);
  expect(html).toContain(new Date(snapshot.startDate).toLocaleDateString(undefined,
    { year: "numeric", month: "long", day: "numeric", timeZone: "Asia/Dhaka" }));
  expect(html).toContain("Test &lt;terms&gt; &amp; conditions");
  expect(html).toContain(facts.productName);
  expect(html).toContain(facts.locationName);
  expect(html).toContain(facts.customerName);
});
