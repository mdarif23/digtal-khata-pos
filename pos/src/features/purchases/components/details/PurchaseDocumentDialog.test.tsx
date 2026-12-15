import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PurchaseDocumentDialog } from "./PurchaseDocumentDialog";

vi.mock("@/features/pos/hooks/usePrintReceipt", () => ({
  printHtmlInIframe: vi.fn(),
}));
import { printHtmlInIframe } from "@/features/pos/hooks/usePrintReceipt";

vi.mock("../../purchaseComms.api", () => ({
  getPurchaseDocumentHtmlApi: vi.fn(),
  downloadPurchaseDocumentPdfApi: vi.fn(),
}));
import {
  downloadPurchaseDocumentPdfApi,
  getPurchaseDocumentHtmlApi,
} from "../../purchaseComms.api";

const mockedGetHtml = vi.mocked(getPurchaseDocumentHtmlApi);
const mockedDownloadPdf = vi.mocked(downloadPurchaseDocumentPdfApi);
const mockedPrint = vi.mocked(printHtmlInIframe);

const DOC_HTML =
  "<html><body>PURCHASE ORDER PO-2026-000011</body></html>";

function renderDialog(open = true) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <PurchaseDocumentDialog
        purchaseId={11}
        purchaseOrderNumber="PO-2026-000011"
        open={open}
        onOpenChange={() => {}}
      />
    </QueryClientProvider>,
  );
}

describe("PurchaseDocumentDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows the server-rendered document in the preview iframe", async () => {
    mockedGetHtml.mockResolvedValue(DOC_HTML);
    renderDialog();
    const iframe = await screen.findByTestId("purchase-document-preview");
    expect(iframe.getAttribute("srcdoc")).toContain("PO-2026-000011");
    // Title carries the PO number for context.
    expect(screen.getByText(/PO-2026-000011/)).toBeInTheDocument();
  });

  it("prints the exact fetched HTML through the shared pipeline and closes", async () => {
    mockedGetHtml.mockResolvedValue(DOC_HTML);
    renderDialog();
    await screen.findByTestId("purchase-document-preview");
    await userEvent.click(screen.getByTestId("purchase-document-print"));
    expect(mockedPrint).toHaveBeenCalledWith(DOC_HTML);
    expect(mockedPrint).toHaveBeenCalledTimes(1);
  });

  it("downloads the server PDF named after the PO number", async () => {
    mockedGetHtml.mockResolvedValue(DOC_HTML);
    mockedDownloadPdf.mockResolvedValue(undefined);
    renderDialog();
    await screen.findByTestId("purchase-document-preview");
    await userEvent.click(screen.getByTestId("purchase-document-download"));
    await waitFor(() => {
      expect(mockedDownloadPdf).toHaveBeenCalledWith(11, "PO-2026-000011");
    });
  });

  it("shows a loading state while the document is fetched", async () => {
    mockedGetHtml.mockReturnValue(new Promise(() => {}));
    renderDialog();
    expect(await screen.findByText(/Rendering document/)).toBeInTheDocument();
    // Print disabled until the document arrives.
    expect(screen.getByTestId("purchase-document-print")).toBeDisabled();
  });

  it("does not fetch while closed", () => {
    renderDialog(false);
    expect(mockedGetHtml).not.toHaveBeenCalled();
  });
});
