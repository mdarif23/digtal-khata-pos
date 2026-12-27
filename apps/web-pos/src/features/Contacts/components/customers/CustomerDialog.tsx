import { useState, type FormEvent, type ReactElement } from "react";
import { getErrorMessage } from "@/utils/getErrorMessage";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { patchCustomerConsentApi } from "@/api/customer.api";
import { Label } from "@/components/ui/label";
import { Pencil, Plus, Save } from "lucide-react";
import { createEntityPromiseToast } from "@/lib/toast-utils";
import { useCustomerStore } from "@/store/useCustomerStore";
import type { InputValue } from "@/types/customers.types";
import { usePermissions } from "@/hooks/usePermissions";

const customerFormSchema = z.object({
  name: z.string().trim().min(1, "Customer name is required."),
  phone: z.string().trim().min(1, "Phone number is required."),
  address: z.string().trim(),
  // P3 Phase 1 (F2): empty string = unlimited (no limit); a value must be a
  // non-negative 2-decimal amount.
  creditLimit: z
    .string()
    .trim()
    .refine(
      (v) =>
        v === "" ||
        (/^\d+(\.\d{1,2})?$/.test(v) && Number(v) >= 0 && Number(v) <= 99999999),
      "Credit limit must be a non-negative amount (2 decimals) or empty for unlimited.",
    ),
});

const initialForm = { name: "", phone: "", address: "", creditLimit: "" };

/** Customer snapshot for the edit path (E1-004). */
export interface EditableCustomer {
  id: number;
  name: string;
  phone: string;
  address: string;
  creditLimit?: number | null;
  marketingOptIn?: boolean | undefined;
  transactionalOptOut?: boolean | undefined;
}

/**
 * Add/EDIT customer dialog (same one the /customer page uses). `trigger`
 * swaps the default labeled button — e.g. POS renders an icon-only button.
 * With `editCustomer` the dialog prefills and PATCHes the customer instead
 * of creating one (E1-004: details were permanently uncorrectable).
 */
export function CustomerDialog({
  trigger,
  editCustomer,
  onCreated,
}: {
  trigger?: ReactElement;
  editCustomer?: EditableCustomer;
  onCreated?: (customer: InputValue) => void;
}) {
  const isEdit = editCustomer !== undefined;
  const { hasPermission } = usePermissions();
  const canManageCredit = hasPermission("customers.manage_credit");
  const [open, setOpen] = useState(false);
  const [formData, setFormData] = useState({
    name: editCustomer?.name ?? "",
    phone: editCustomer?.phone ?? "",
    address: editCustomer?.address ?? "",
    creditLimit:
      editCustomer?.creditLimit != null ? String(editCustomer.creditLimit) : "",
  });
  const [formError, setFormError] = useState("");
  // E1-012: consent toggles (edit only — new customers default to opt-out).
  const [marketingOptIn, setMarketingOptIn] = useState(
    editCustomer?.marketingOptIn ?? false,
  );
  const [transactionalOptOut, setTransactionalOptOut] = useState(
    editCustomer?.transactionalOptOut ?? false,
  );
  const [isSubmitting, setIsSubmitting] = useState(false);
  const addCustomer = useCustomerStore((state) => state.addCustomer);
  const updateCustomer = useCustomerStore((state) => state.updateCustomer);

  function handleOpenChange(nextOpen: boolean) {
    if (isSubmitting && !nextOpen) return;
    setOpen(nextOpen);
    setFormError("");
    if (!nextOpen && !isSubmitting) {
      setFormData(
        isEdit
          ? {
              name: editCustomer.name,
              phone: editCustomer.phone,
              address: editCustomer.address,
              creditLimit:
                editCustomer.creditLimit != null
                  ? String(editCustomer.creditLimit)
                  : "",
            }
          : initialForm,
      );
      setMarketingOptIn(editCustomer?.marketingOptIn ?? false);
      setTransactionalOptOut(editCustomer?.transactionalOptOut ?? false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // React portal events also bubble to the parent sale form.
    event.stopPropagation();
    const result = customerFormSchema.safeParse(formData);
    if (!result.success) {
      setFormError(result.error.issues[0]?.message ?? "Check the form fields.");
      return;
    }

    setFormError("");
    setIsSubmitting(true);
    // P3 Phase 1 (F2): empty limit = unlimited (null); a value is ৳ amount.
    const creditLimit =
      result.data.creditLimit === "" ? null : Number(result.data.creditLimit);
    try {
      const saved = await createEntityPromiseToast({
        data: {
          id: isEdit ? editCustomer.id : 0,
          name: result.data.name,
          phone: result.data.phone,
          address: result.data.address,
          ...(canManageCredit && { creditLimit }),
        },
        apiCall: isEdit
          ? (payload: {
              id: number;
              name: string;
              phone: string;
              address: string;
              creditLimit?: number | null;
            }) => updateCustomer(payload.id, payload)
          : addCustomer,
        entityName: isEdit ? "Customer updated" : "Customer",
        displayName: result.data.name,
      });
      // E1-012: persist consent changes (edit only) — the endpoint existed
      // but nothing in the app could reach it.
      if (
        isEdit &&
        (marketingOptIn !== (editCustomer.marketingOptIn ?? false) ||
          transactionalOptOut !== (editCustomer.transactionalOptOut ?? false))
      ) {
        await patchCustomerConsentApi(editCustomer.id, {
          ...(marketingOptIn !== (editCustomer.marketingOptIn ?? false)
            ? { marketingOptIn }
            : {}),
          ...(transactionalOptOut !==
          (editCustomer.transactionalOptOut ?? false)
            ? { transactionalOptOut }
            : {}),
        });
      }
      if (!isEdit) onCreated?.(saved);
      setFormData(initialForm);
      setOpen(false);
    } catch (error: unknown) {
      setFormError(
        getErrorMessage(error),
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger
        render={
          trigger ??
          (isEdit ? (
            <Button variant="ghost" size="sm" className="h-8 px-2 text-xs">
              <Pencil />
              Edit
            </Button>
          ) : (
            <Button>
              <Plus />
              Add customer
            </Button>
          ))
        }
      />
      <DialogContent className="sm:max-w-lg">
        <form className="space-y-5" onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>
              {isEdit ? "Edit customer" : "Add customer"}
            </DialogTitle>
            <DialogDescription>
              {isEdit
                ? "Correct the customer's contact information."
                : "Add contact information to your customer directory."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="customer-name">Name</Label>
              <Input
                id="customer-name"
                autoComplete="name"
                placeholder="Customer name"
                value={formData.name}
                onChange={(event) =>
                  setFormData((current) => ({
                    ...current,
                    name: event.target.value,
                  }))
                }
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="customer-phone">Phone</Label>
              <Input
                id="customer-phone"
                type="tel"
                autoComplete="tel"
                placeholder="Phone number"
                value={formData.phone}
                onChange={(event) =>
                  setFormData((current) => ({
                    ...current,
                    phone: event.target.value,
                  }))
                }
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="customer-address">Address</Label>
              <Input
                id="customer-address"
                autoComplete="street-address"
                placeholder="Address (optional)"
                value={formData.address}
                onChange={(event) =>
                  setFormData((current) => ({
                    ...current,
                    address: event.target.value,
                  }))
                }
              />
            </div>
            {canManageCredit && <div className="space-y-2">
              <Label htmlFor="customer-credit-limit">Credit limit</Label>
              <Input
                id="customer-credit-limit"
                inputMode="decimal"
                placeholder="Empty = unlimited"
                value={formData.creditLimit}
                onChange={(event) =>
                  setFormData((current) => ({
                    ...current,
                    creditLimit: event.target.value,
                  }))
                }
              />
              <p className="text-xs text-muted-foreground">
                Maximum outstanding due this customer may carry. Empty means
                unlimited; 0 blocks due sales entirely.
              </p>
            </div>}
            {isEdit ? (
              // E1-012: consent is recorded on the customer — the comms
              // engine enforces it, but there was no way to SET it from the
              // app (E1-012).
              <div className="grid gap-2 rounded-md border border-dashed p-2">
                <span className="text-xs font-medium text-muted-foreground">
                  Communication consent
                </span>
                <label className="flex items-center justify-between gap-2 text-sm">
                  <span>Marketing opt-in (offers &amp; promotions)</span>
                  <Switch
                    checked={marketingOptIn}
                    onCheckedChange={setMarketingOptIn}
                    aria-label="Marketing opt-in"
                  />
                </label>
                <label className="flex items-center justify-between gap-2 text-sm">
                  <span>Transactional opt-out (receipts &amp; due reminders)</span>
                  <Switch
                    checked={transactionalOptOut}
                    onCheckedChange={setTransactionalOptOut}
                    aria-label="Transactional opt-out"
                  />
                </label>
              </div>
            ) : null}
            {formError ? (
              <p role="alert" className="text-sm text-destructive">
                {formError}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={isSubmitting}
              onClick={() => handleOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting ? (
                "Saving…"
              ) : (
                <>
                  <Save />
                  Save customer
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
