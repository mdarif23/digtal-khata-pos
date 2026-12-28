import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProductType } from "@/features/products/public/catalog-types";
import { WindowsLabelDialog } from "../WindowsLabelDialog";

const mocks = vi.hoisted(() => ({ bitmap: vi.fn(), scope: vi.fn() }));
vi.mock("@/features/barcodes/public/thermal-label", () => ({ thermalLabelBitmap: mocks.bitmap }));
vi.mock("../../../public/catalog-scope", () => ({ productCatalogScope: mocks.scope }));
vi.mock("@/api/axios.js", () => ({ default: {} }));

const printLabel = vi.fn();
const variant = { id: 11, sku: "SMALL", status: "active", barcode: "50381234", sellingPrice: 123,
  options: [{ value: "Small" }] };
const products = [{ id: 7, name: "Widget", status: "active", variants: [
  variant, { ...variant, id: 12, status: "inactive" }, { ...variant, id: 13, barcode: null },
] }] as ProductType[];
const dialog = (checkedAt: number | undefined, rows = products) =>
  <WindowsLabelDialog products={rows} checkedAt={checkedAt} close={vi.fn()} />;
const button = () => screen.getByRole("button", { name: "Print one label" });
function choose() {
  const option = screen.getByRole("option", { name: /Widget Small.*50381234/ }) as HTMLOptionElement;
  fireEvent.change(screen.getByRole("combobox"), { target: { value: option.value } });
}
beforeEach(() => {
  vi.stubGlobal("ezposDesktop", { terminalId: 1, printLabel });
  mocks.scope.mockReturnValue("shop:1");
  mocks.bitmap.mockResolvedValue("mock-raster");
  printLabel.mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

it("requires an active variant with a barcode and sends one explicit 50 × 38 job", async () => {
  render(dialog(Date.now()));
  expect(screen.getAllByRole("option")).toHaveLength(2);
  expect(button()).toBeDisabled();
  choose();
  expect(screen.getByText(/৳ 123.00/)).toBeVisible();
  const submit = button();
  for (const key of "50381234") fireEvent.keyDown(submit, { key });
  expect(fireEvent.keyDown(submit, { key: "Enter" })).toBe(false);
  expect(printLabel).not.toHaveBeenCalled();
  fireEvent.click(submit);
  fireEvent.click(submit);
  expect(await screen.findByText(/sent to the Windows queue/)).toBeVisible();
  expect(mocks.bitmap).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ variantId: 11, variantLabel: "Small", barcode: "50381234" }));
  expect(printLabel).toHaveBeenCalledExactlyOnceWith("mock-raster");
  expect(button()).toBeDisabled();
});

it.each(["LABEL_OFFLINE", "LABEL_ATTENTION", "LABEL_UNVERIFIED", "PAPER_OUT", "BUSY", "UNAVAILABLE", "UNCERTAIN", "unexpected"])(
  "shows safe advice for %s without automatic retries", async code => {
    printLabel.mockRejectedValue(new Error("IPC printLabel failed: " + code + " private details"));
    render(dialog(Date.now()));
    choose();
    fireEvent.click(button());
    const alert = await screen.findByRole("alert");
    expect(alert).not.toHaveTextContent("private details");
    expect(alert).toHaveTextContent(code === "PAPER_OUT" ? /load the labels/i : code === "BUSY" ? /busy/i
      : code.startsWith("LABEL_") ? /nothing sent/i : code === "UNAVAILABLE" ? /connection/i : /uncertain/i);
    expect(button()).toBeDisabled();
    expect(printLabel).toHaveBeenCalledTimes(1);
  },
);

it("blocks cached or stale pages and invalidates the choice if a price changes", () => {
  const { rerender } = render(dialog(undefined));
  expect(screen.getByRole("combobox")).toBeDisabled();
  rerender(dialog(Date.now() - 300_000));
  expect(screen.getByRole("combobox")).toBeDisabled();
  rerender(dialog(Date.now()));
  choose();
  rerender(dialog(Date.now(), [{ ...products[0]!, variants: [{ ...products[0]!.variants[0]!, sellingPrice: 90 }] }]));
  expect(button()).toBeDisabled();
  expect(printLabel).not.toHaveBeenCalled();
});

it("cancels before dispatch when the register changes while drawing the label", async () => {
  let complete!: (value: string) => void;
  mocks.bitmap.mockReturnValue(new Promise<string>(resolve => { complete = resolve; }));
  render(dialog(Date.now()));
  choose();
  fireEvent.click(button());
  await waitFor(() => expect(mocks.bitmap).toHaveBeenCalledOnce());
  mocks.scope.mockReturnValue("shop:2");
  await act(async () => complete("mock-raster"));
  expect(screen.getByRole("alert")).toHaveTextContent("No label sent");
  expect(printLabel).not.toHaveBeenCalled();
});
