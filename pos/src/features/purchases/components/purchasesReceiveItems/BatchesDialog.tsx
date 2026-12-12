import { useRef, useState } from "react";
import { PurchasesItems } from "../../purchase.types";
import { Controller, useForm, useWatch, type UseFormReturn } from "react-hook-form";
import {
  createBatchSchema,
  BatchSchemaTypeInput,
  BatchSchemaTypeOutput,
} from "../../schemas/batch.schema";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { BatchDatePicker } from "./BatchDatePicker";
import { BatchListTable } from "./BatchListTable";
import { ReceiveItemsFormValues } from "../../schemas/receiveItem.schema";
import { roundQuantity } from "../../utils/uom";
import { BarcodeScannerInput } from "@/features/barcodes/scanning/BarcodeScannerInput";
import { parseGs1BatchLabel } from "@/features/barcodes/scanning/gs1BatchLabel";

export function BatchesDialog({
  item,
  form,
  index,
}: {
  item: PurchasesItems;
  form: UseFormReturn<ReceiveItemsFormValues>;
  index: number;
}) {
  const [open, setOpen] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const scanInput = useRef<HTMLInputElement>(null);
  const requirements = {
    manufacture: item.batchManufactureDateRequired ?? false,
    expiry: item.batchExpiryDateRequired ?? true,
  };

  const batchForm = useForm<
    BatchSchemaTypeInput,
    unknown,
    BatchSchemaTypeOutput
  >({
    resolver: zodResolver(createBatchSchema(requirements)),
    defaultValues: {
      batchNumber: "",
      quantity: 0,
      manufacturedDate: "",
      expiryDate: "",
      manufacturerName: "",
      manufacturerLotNumber: "",
    },
  });
  function resetEditor() {
    setEditingIndex(null);
    setScanError(null);
    batchForm.reset();
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (!nextOpen) resetEditor();
  }
  const receiveNow =
    useWatch({
      control: form.control,
      name: `items.${index}.receiveNow`,
    }) ?? 0;
  const currentBatches =
    useWatch({
      control: form.control,
      name: `items.${index}.batches`,
    }) ?? [];
  const batchTotal = roundQuantity(currentBatches.reduce(
    (sum, batch) => sum + batch.quantity,
    0,
  ));
  const remainingQuantity = roundQuantity(receiveNow - batchTotal);
  const editingQuantity = editingIndex === null ? 0 : currentBatches[editingIndex]?.quantity ?? 0;
  const availableQuantity = Math.max(0, roundQuantity(remainingQuantity + editingQuantity));
  const batchError = form.formState.errors.items?.[index]?.batches?.message;

  function handleLabelScan(raw: string) {
    if (!raw.trim()) return;
    try {
      const { batchNumber, expiryDate } = parseGs1BatchLabel(raw);
      setScanError(null);
      batchForm.setValue("batchNumber", batchNumber, { shouldDirty: true });
      batchForm.setValue("expiryDate", expiryDate, { shouldDirty: true });
      void batchForm.trigger(["batchNumber", "expiryDate"]);
    } catch (error) {
      setScanError(error instanceof Error ? error.message : "Could not read the GS1 label.");
    }
  }

  function onSubmit(data: BatchSchemaTypeOutput) {
    if (item.receiveDay && data.expiryDate) {
      const expiry = data.expiryDate.toISOString().slice(0, 10);
      const days = (Date.parse(expiry) - Date.parse(item.receiveDay)) / 86_400_000;
      const minimum = item.minReceiveDays ?? 0;
      if (days < minimum) {
        batchForm.setError("expiryDate", {
          type: "validate",
          message: days < 0
            ? "This batch has expired. Record its units as rejected."
            : `This batch needs at least ${minimum} days of remaining shelf life.`,
        });
        return;
      }
    }
    if (data.quantity > availableQuantity) {
      batchForm.setError("quantity", {
        type: "validate",
        message: `This batch can have up to ${availableQuantity} units.`,
      });
      return;
    }

    const existingBatches = form.getValues(`items.${index}.batches`) ?? [];
    if (existingBatches.some((batch, i) => i !== editingIndex && batch.batchNumber.trim() === data.batchNumber)) {
      batchForm.setError("batchNumber", {
        type: "validate",
        message: "This batch number is already assigned to the receipt line.",
      });
      return;
    }
    const updatedBatches = editingIndex === null
      ? [...existingBatches, data]
      : existingBatches.map((batch, i) => i === editingIndex ? data : batch);
    form.setValue(`items.${index}.batches`, updatedBatches, {
      shouldValidate: true,
      shouldDirty: true,
    });

    resetEditor();
  }

  const handleEditBatch = (batchIndex: number) => {
    const batch = currentBatches[batchIndex];
    if (!batch) return;
    setEditingIndex(batchIndex);
    batchForm.reset({
      ...batch,
      manufacturedDate: batch.manufacturedDate?.toISOString().slice(0, 10) ?? "",
      expiryDate: batch.expiryDate?.toISOString().slice(0, 10) ?? "",
      manufacturerName: batch.manufacturerLot?.manufacturer ?? "",
      manufacturerLotNumber: batch.manufacturerLot?.lotNumber ?? "",
    });
  };

  const handleRemoveBatch = (batchIndex: number) => {
    const currentBatches = form.getValues(`items.${index}.batches`) || [];
    const updatedBatches = currentBatches.filter((_, i) => i !== batchIndex);
    form.setValue(`items.${index}.batches`, updatedBatches, {
      shouldValidate: true,
      shouldDirty: true,
    });
    if (editingIndex === batchIndex) resetEditor();
    else if (editingIndex !== null && batchIndex < editingIndex) setEditingIndex(editingIndex - 1);
  };
  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger
        render={
          <Button type="button" className="hover:cursor-pointer">
            Batches ({currentBatches.length})
          </Button>
        }
      />
      <DialogContent initialFocus={scanInput} className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Batch Information</DialogTitle>
          <DialogDescription>
            {item.variantName || item.productName} · Assign {receiveNow} units across batches.{" "}
            {remainingQuantity < 0 ? `${-remainingQuantity} overassigned.` : `${remainingQuantity} remaining.`}
            {(item.minReceiveDays ?? 0) > 0 && ` Each batch needs at least ${item.minReceiveDays} days of shelf life.`}
          </DialogDescription>
        </DialogHeader>
        <Field data-invalid={Boolean(scanError)}>
          <FieldLabel htmlFor={`batch-label-${item.id}`}>Supplier barcode</FieldLabel>
          <BarcodeScannerInput
            ref={scanInput}
            id={`batch-label-${item.id}`}
            scanner={{ handleScan: handleLabelScan }}
            captureGroupSeparator
            placeholder="Scan a GS1 label or paste and press Enter"
            autoComplete="off"
            aria-invalid={Boolean(scanError)}
          />
          {scanError && <FieldError>{scanError}</FieldError>}
        </Field>
        <FieldGroup onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && event.target instanceof HTMLInputElement) {
            event.preventDefault();
            if (availableQuantity > 0) void batchForm.handleSubmit(onSubmit)();
          }
        }}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Controller
              name="batchNumber"
              control={batchForm.control}
              render={({ field, fieldState }) => (
                <Field data-invalid={fieldState.invalid}>
                  <FieldLabel htmlFor={field.name}>Batch Number</FieldLabel>
                  <Input id={field.name} {...field} placeholder="Enter batch number" />
                  {fieldState.error && <FieldError>{fieldState.error.message}</FieldError>}
                </Field>
              )}
            />
            <Controller
              name="quantity"
              control={batchForm.control}
              render={({ field, fieldState }) => (
                <Field data-invalid={fieldState.invalid}>
                  <FieldLabel htmlFor={field.name}>Quantity</FieldLabel>
                  <Input
                    min={1}
                    max={availableQuantity}
                    step="0.001"
                    id={field.name}
                    {...field}
                    type="number"
                    disabled={availableQuantity === 0}
                    aria-label="Batch quantity"
                    value={field.value ?? ""}
                  />
                  {fieldState.error && (
                    <FieldError>{fieldState.error.message}</FieldError>
                  )}
                </Field>
              )}
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <BatchDatePicker
              name="manufacturedDate"
              control={batchForm.control}
              label="Manufacture date"
              required={requirements.manufacture}
            />
            <BatchDatePicker
              name="expiryDate"
              control={batchForm.control}
              label="Expiry date"
              required={requirements.expiry}
            />
          </div>
          <details open={editingIndex !== null && Boolean(currentBatches[editingIndex]?.manufacturerLot) || undefined}>
            <summary className="cursor-pointer text-sm font-medium">Manufacturer lot (optional)</summary>
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              {([
                ["manufacturerName", "Manufacturer"],
                ["manufacturerLotNumber", "Manufacturer lot number"],
              ] as const).map(([name, label]) => (
                <Controller key={name} name={name} control={batchForm.control}
                  render={({ field, fieldState }) => (
                    <Field data-invalid={fieldState.invalid}>
                      <FieldLabel htmlFor={name}>{label}</FieldLabel>
                      <Input id={name} {...field} value={field.value ?? ""} />
                      {fieldState.error && <FieldError>{fieldState.error.message}</FieldError>}
                    </Field>
                  )} />
              ))}
            </div>
          </details>
          <div className="flex justify-end gap-2">
              {editingIndex !== null && (
                <Button type="button" variant="outline" onClick={resetEditor}>Cancel edit</Button>
              )}
              <Button
                type="button"
                disabled={availableQuantity === 0}
                onClick={() => batchForm.handleSubmit(onSubmit)()}
              >
                {editingIndex === null ? "Add batch" : "Save batch"}
              </Button>
          </div>
        </FieldGroup>
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
              <h2 className="text-lg font-semibold">Batch list</h2>
              <p className="text-sm text-muted-foreground">
                {batchTotal} / {receiveNow} units assigned
              </p>
          </div>
          {batchError && (
              <p className="text-sm text-destructive" role="alert">
                {batchError}
              </p>
          )}
          <div className="overflow-x-auto rounded-box border border-base-content/5 bg-base-100">
              {currentBatches.length > 0 ? (
                <BatchListTable
                  batchList={currentBatches}
                  handleRemoveBatch={handleRemoveBatch}
                  handleEditBatch={handleEditBatch}
                />
              ) : (
                <p className="p-4 text-center text-sm text-muted-foreground">
                  No batches added yet.
                </p>
              )}
          </div>
        </div>
        <DialogFooter>
          <DialogClose
            render={
              <Button type="button" variant="outline">
                Done
              </Button>
            }
          />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
