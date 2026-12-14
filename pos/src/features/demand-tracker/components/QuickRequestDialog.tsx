import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n/index.js";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { PackagePlus, Search } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
import { toast } from "@/components/ui/toast.js";
import { getErrorMessage } from "@/utils/getErrorMessage.js";
import { useProductsQuery } from "@/features/products/hooks/useProducts.js";
import { useCustomersQuery } from "@/features/customers/hooks/useCustomers.js";
import {
  useCreateDemandRequest,
  useDemandSuggestions,
  useDebouncedValue,
} from "../hooks/useDemand.js";

/**
 * POS quick "Customer Requested Product" dialog (Phase 1). Target: a
 * cashier records a request in 5–10 seconds — product name is the only
 * required field; everything else is optional. Suggestions combine
 * previously requested demands (server) with in-catalog products (client
 * cache), so the same product aggregates instead of forking. Never touches
 * cart state — checkout stays untouched (master prompt rule 8).
 */

const quickRequestSchema = z.object({
  name: z.string().trim().min(1).max(100),
  quantity: z.coerce.number().int().min(1).max(9999).default(1),
  customerId: z.number().int().positive().nullable(),
  estimatedBudget: z.coerce.number().min(0).optional(),
  interestStatus: z.enum(["none", "interested", "wants_notification"]),
  notes: z.string().trim().max(300).optional(),
});
type QuickRequestValues = z.input<typeof quickRequestSchema>;

interface CatalogSuggestion {
  productId: number;
  name: string;
  price: number;
}

export function QuickRequestDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const createRequest = useCreateDemandRequest();
  // One idempotency token per dialog session: a double-click submit
  // replays to the same request, a fresh dialog records a fresh one.
  const [clientToken, setClientToken] = useState(() => crypto.randomUUID());
  const [nameQuery, setNameQuery] = useState("");
  const debouncedName = useDebouncedValue(nameQuery.trim());
  const [serverError, setServerError] = useState<string | null>(null);

  const form = useForm<QuickRequestValues, unknown, z.output<typeof quickRequestSchema>>({
    resolver: zodResolver(quickRequestSchema),
    defaultValues: {
      name: "",
      quantity: 1,
      customerId: null,
      estimatedBudget: undefined,
      interestStatus: "none",
      notes: "",
    },
  });

  const suggestionsQuery = useDemandSuggestions(debouncedName, open);
  const serverSuggestions = useMemo(
    () => suggestionsQuery.data ?? [],
    [suggestionsQuery.data],
  );
  const products = useProductsQuery(open).data ?? [];
  const customers = useCustomersQuery().data ?? [];

  // Reset per dialog session so each request starts clean.
  useEffect(() => {
    if (open) {
      setClientToken(crypto.randomUUID());
      setNameQuery("");
      setServerError(null);
      form.reset({
        name: "",
        quantity: 1,
        customerId: null,
        estimatedBudget: undefined,
        interestStatus: "none",
        notes: "",
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // In-catalog matches from the client-cached catalog (no API call).
  const catalogSuggestions = useMemo<CatalogSuggestion[]>(() => {
    const query = debouncedName.toLowerCase();
    if (query.length < 2) return [];
    return products
      .filter((product) => product.name.toLowerCase().includes(query))
      .slice(0, 3)
      .map((product) => {
        const defaultVariant =
          product.variants.find((variant) => variant.isDefault) ??
          product.variants[0];
        return {
          productId: product.id,
          name: product.name,
          price: Number(defaultVariant?.sellingPrice ?? 0),
        };
      });
  }, [debouncedName, products]);

  const showSuggestions =
    debouncedName.length >= 2 &&
    (serverSuggestions.length > 0 || catalogSuggestions.length > 0);

  const customerOptions = customers.map((customer) => ({
    label: customer.name,
    value: customer.id,
  }));

  const submit = form.handleSubmit(async (values) => {
    setServerError(null);
    try {
      const result = await createRequest.mutateAsync({
        name: values.name,
        quantity: values.quantity,
        customerId: values.customerId,
        ...(values.estimatedBudget !== undefined && { estimatedBudget: values.estimatedBudget }),
        interestStatus: values.interestStatus,
        ...(values.notes && { notes: values.notes }),
        clientToken,
        source: "pos_quick",
      });
      if (result.replayed) {
        toast.add({
          type: "info",
          title: t("pos:demand.replayTitle", {
            defaultValue: "Request already recorded",
          }),
          description: t("pos:demand.replayDescription", {
            defaultValue: "This submission was already saved a moment ago.",
          }),
        });
      } else if (result.aggregated) {
        toast.add({
          type: "success",
          title: t("pos:demand.aggregatedTitle", {
            defaultValue: "Request added to existing demand",
          }),
          description: t("pos:demand.aggregatedDescription", {
            defaultValue:
              "{{name}} now has {{count}} customer requests.",
            name: result.demand.name,
            count: result.demand.requestCount,
          }),
        });
      } else {
        toast.add({
          type: "success",
          title: t("pos:demand.createdTitle", {
            defaultValue: "Customer request recorded",
          }),
          description: t("pos:demand.createdDescription", {
            defaultValue: "The owner will see this in the demand tracker.",
          }),
        });
      }
      onOpenChange(false);
    } catch (error) {
      const message = getErrorMessage(error);
      setServerError(message);
      toast.add({
        type: "error",
        title: t("pos:demand.failedTitle", {
          defaultValue: "Could not record the request",
        }),
        description: message,
      });
    }
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-hotkey-ignore
        className="sm:max-w-lg"
        aria-describedby="quick-request-description"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <PackagePlus className="size-5" aria-hidden="true" />
            {t("pos:demand.title", {
              defaultValue: "Customer Requested Product",
            })}
          </DialogTitle>
          <DialogDescription id="quick-request-description">
            {t("pos:demand.description", {
              defaultValue:
                "Record what the customer asked for — product name is enough. Repeat requests add up so the owner can decide to stock it.",
            })}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={submit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="demand-name">
              {t("pos:demand.nameLabel", { defaultValue: "Product name" })}
              <span className="ml-1 text-destructive">*</span>
            </Label>
            <div className="relative">
              <Search
                className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                id="demand-name"
                autoFocus
                autoComplete="off"
                className="pl-8"
                placeholder={t("pos:demand.namePlaceholder", {
                  defaultValue: "e.g. Scientific Calculator",
                })}
                {...form.register("name", {
                  onChange: (event) => setNameQuery(event.target.value),
                })}
              />
            </div>
            {showSuggestions ? (
              <div className="mt-1 overflow-hidden rounded-lg border">
                {serverSuggestions.map((suggestion) => (
                  <button
                    key={`demand-${suggestion.id}`}
                    type="button"
                    className="flex w-full items-center justify-between gap-2 border-b px-3 py-2 text-left text-sm last:border-b-0 hover:bg-muted"
                    onClick={() => {
                      form.setValue("name", suggestion.name);
                      setNameQuery(suggestion.name);
                    }}
                  >
                    <span className="truncate">{suggestion.name}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {t("pos:demand.requestedTimes", {
                        defaultValue: "requested {{count}}×",
                        count: suggestion.requestCount,
                      })}
                    </span>
                  </button>
                ))}
                {catalogSuggestions.map((suggestion) => (
                  <button
                    key={`catalog-${suggestion.productId}`}
                    type="button"
                    className="flex w-full items-center justify-between gap-2 border-b px-3 py-2 text-left text-sm last:border-b-0 hover:bg-muted"
                    onClick={() => {
                      form.setValue("name", suggestion.name);
                      setNameQuery(suggestion.name);
                    }}
                  >
                    <span className="truncate">{suggestion.name}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {t("pos:demand.inCatalog", {
                        defaultValue: "in catalog — ৳{{price}}",
                        price: suggestion.price,
                      })}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
            {form.formState.errors.name ? (
              <p className="text-xs text-destructive">
                {form.formState.errors.name.message}
              </p>
            ) : null}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="demand-quantity">
                {t("pos:demand.quantityLabel", { defaultValue: "Quantity" })}
              </Label>
              <Input
                id="demand-quantity"
                type="number"
                min={1}
                {...form.register("quantity")}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="demand-budget">
                {t("pos:demand.budgetLabel", {
                  defaultValue: "Customer budget (৳)",
                })}
              </Label>
              <Input
                id="demand-budget"
                type="number"
                min={0}
                step="0.01"
                {...form.register("estimatedBudget")}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>
              {t("pos:demand.customerLabel", {
                defaultValue: "Customer (optional)",
              })}
            </Label>
            <Controller
              name="customerId"
              control={form.control}
              render={({ field }) => {
                const selected =
                  customerOptions.find((c) => c.value === field.value) ?? null;
                return (
                  <Combobox
                    items={customerOptions}
                    value={selected}
                    onValueChange={(customer) =>
                      field.onChange(customer?.value ?? null)
                    }
                    itemToStringValue={(customer) => customer.label}
                  >
                    <ComboboxInput
                      className="w-full"
                      placeholder={t("pos:demand.customerPlaceholder", {
                        defaultValue: "Walk-in (no customer)",
                      })}
                      showClear
                    />
                    <ComboboxContent>
                      <ComboboxEmpty>
                        {t("pos:demand.customerEmpty", {
                          defaultValue: "No customer found.",
                        })}
                      </ComboboxEmpty>
                      <ComboboxList>
                        {(customer) => (
                          <ComboboxItem
                            key={customer.value}
                            value={customer}
                          >
                            {customer.label}
                          </ComboboxItem>
                        )}
                      </ComboboxList>
                    </ComboboxContent>
                  </Combobox>
                );
              }}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="demand-interest">
                {t("pos:demand.interestLabel", { defaultValue: "Interest" })}
              </Label>
              <Controller
                name="interestStatus"
                control={form.control}
                render={({ field }) => (
                  <Select
                    value={field.value}
                    onValueChange={(value) =>
                      field.onChange(
                        value as "none" | "interested" | "wants_notification",
                      )
                    }
                  >
                    <SelectTrigger id="demand-interest" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">
                        {t("pos:demand.interestNone", {
                          defaultValue: "Just asked",
                        })}
                      </SelectItem>
                      <SelectItem value="interested">
                        {t("pos:demand.interestInterested", {
                          defaultValue: "Wants to buy",
                        })}
                      </SelectItem>
                      <SelectItem value="wants_notification">
                        {t("pos:demand.interestNotify", {
                          defaultValue: "Notify when available",
                        })}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                )}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="demand-notes">
                {t("pos:demand.notesLabel", { defaultValue: "Notes" })}
              </Label>
              <Textarea
                id="demand-notes"
                rows={2}
                className="resize-none"
                {...form.register("notes")}
              />
            </div>
          </div>

          {serverError ? (
            <p className="text-sm text-destructive" role="alert">
              {serverError}
            </p>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              {t("pos:demand.cancel", { defaultValue: "Cancel" })}
            </Button>
            <Button type="submit" disabled={createRequest.isPending}>
              {createRequest.isPending
                ? t("pos:demand.saving", { defaultValue: "Saving…" })
                : t("pos:demand.save", {
                    defaultValue: "Record request",
                  })}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
