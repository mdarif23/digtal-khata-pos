import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { expect, it } from "vitest";
import type { PurchasesItems } from "../../purchase.types";
import type { ReceiveItemsFormValues } from "../../schemas/receiveItem.schema";
import { BatchesDialog } from "./BatchesDialog";

const item = { productName: "Juice", batchExpiryDateRequired: true } as PurchasesItems;

function TestDialog() {
  const form = useForm<ReceiveItemsFormValues>({
    defaultValues: { items: [{ receiveNow: 2, batches: [] }] },
  });
  return <BatchesDialog index={0} item={item} form={form} />;
}

it("validates typed dates and edits an assigned batch when all units are assigned", async () => {
  render(<TestDialog />);
  fireEvent.click(screen.getByRole("button", { name: "Batches (0)" }));
  const dialog = within(await screen.findByRole("dialog"));
  const batchNumber = dialog.getByRole("textbox", { name: "Batch Number" });
  const quantity = dialog.getByRole("spinbutton", { name: "Batch quantity" });
  const manufacture = dialog.getByRole("textbox", { name: "Manufacture date (optional)" });
  const expiry = dialog.getByRole("textbox", { name: "Expiry date" });
  const add = dialog.getByRole("button", { name: "Add batch" });

  fireEvent.change(batchNumber, { target: { value: "LOT-01" } });
  fireEvent.change(quantity, { target: { value: "2" } });
  fireEvent.click(add);
  expect(await dialog.findByText("Expiry date is required.")).toBeInTheDocument();
  fireEvent.change(expiry, { target: { value: "2027-02-30" } });
  fireEvent.click(add);
  expect(await dialog.findByText("Enter a valid date in YYYY-MM-DD format.")).toBeInTheDocument();
  fireEvent.change(expiry, { target: { value: "2027-03-15" } });
  fireEvent.keyDown(expiry, { key: "Enter" });

  expect(await dialog.findByRole("cell", { name: "2027-03-15" })).toBeInTheDocument();
  expect(dialog.getByRole("columnheader", { name: "Expiry date" })).toBeInTheDocument();
  expect(add).toBeDisabled();

  fireEvent.click(dialog.getByRole("button", { name: "Edit batch LOT-01" }));
  expect(batchNumber).toHaveValue("LOT-01");
  expect(quantity).toHaveValue(2);
  expect(expiry).toHaveValue("2027-03-15");
  fireEvent.change(manufacture, { target: { value: "2027-03-16" } });
  const save = dialog.getByRole("button", { name: "Save batch" });
  fireEvent.click(save);
  expect(await dialog.findByText("Expiry date cannot be before the manufacture date.")).toBeInTheDocument();
  fireEvent.change(expiry, { target: { value: "2027-06-01" } });
  fireEvent.click(save);
  expect(await dialog.findByRole("cell", { name: "2027-06-01" })).toBeInTheDocument();
  expect(dialog.getByRole("cell", { name: "2027-03-16" })).toBeInTheDocument();
  expect(dialog.getAllByRole("cell", { name: "LOT-01" })).toHaveLength(1);
});

it("uses a supplier scan to fill the draft without assigning a batch", async () => {
  render(<TestDialog />);
  fireEvent.click(screen.getByRole("button", { name: "Batches (0)" }));
  const dialog = within(await screen.findByRole("dialog"));
  const scan = dialog.getByRole("textbox", { name: "Supplier barcode" });
  await waitFor(() => expect(scan).toHaveFocus());
  const batchNumber = dialog.getByRole("textbox", { name: "Batch Number" });
  const expiry = dialog.getByRole("textbox", { name: "Expiry date" });
  const quantity = dialog.getByRole("spinbutton", { name: "Batch quantity" });
  fireEvent.change(quantity, { target: { value: "2" } });

  fireEvent.change(scan, { target: { value: "(10)LOT-01(17)270230" } });
  fireEvent.keyDown(scan, { key: "Enter" });
  expect(dialog.getByText("Invalid GS1 expiry date.")).toBeInTheDocument();
  expect(batchNumber).toHaveValue("");
  expect(expiry).toHaveValue("");

  fireEvent.change(scan, { target: { value: "]d2010951234567890110LOT-01" } });
  fireEvent.keyDown(scan, { key: "]", code: "BracketRight", ctrlKey: true });
  expect(scan).toHaveValue("]d2010951234567890110LOT-01\x1d");
  fireEvent.change(scan, { target: { value: `${(scan as HTMLInputElement).value}17271231` } });
  fireEvent.keyDown(scan, { key: "Enter" });
  expect(batchNumber).toHaveValue("LOT-01");
  expect(expiry).toHaveValue("2027-12-31");
  expect(quantity).toHaveValue(2);
  expect(dialog.getByText("No batches added yet.")).toBeInTheDocument();
  expect(dialog.queryByText("Invalid GS1 expiry date.")).toBeNull();

  fireEvent.click(dialog.getByRole("button", { name: "Add batch" }));
  expect(await dialog.findByRole("cell", { name: "LOT-01" })).toBeInTheDocument();
});
