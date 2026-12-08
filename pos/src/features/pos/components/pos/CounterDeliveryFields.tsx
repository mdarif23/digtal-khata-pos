import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useCustomerStore } from "@/store/useCustomerStore";
import { useWatch, type UseFormReturn } from "react-hook-form";
import { useTranslation } from "react-i18next";
import type { CartSchemaType } from "../../schemas/cart.schema";

export function CounterDeliveryFields({ form }: { form: UseFormReturn<CartSchemaType> }) {
  const { t } = useTranslation("payment");
  const delivery = useWatch({ control: form.control, name: "delivery" });
  const errors = form.formState.errors.delivery;

  return (
    <fieldset className="space-y-3 rounded-lg border border-border p-3">
      <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
        <input type="checkbox" checked={delivery !== undefined} onChange={(event) => {
          if (event.target.checked) {
            const customer = useCustomerStore.getState().showCustomerInfo;
            form.setValue("delivery", {
              name: customer?.name?.slice(0, 100) ?? "", phone: customer?.phone ?? "",
              address: customer?.address?.slice(0, 250) ?? "", instructions: "",
            }, { shouldDirty: true });
          } else {
            form.unregister("delivery");
          }
        }} />
        {t("delivery.enabled")}
      </label>
      {delivery && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="checkout-delivery-name">{t("delivery.name")}</Label>
            <Input id="checkout-delivery-name" autoComplete="shipping name" maxLength={100}
              aria-invalid={Boolean(errors?.name)} aria-describedby={errors?.name ? "checkout-delivery-name-error" : undefined}
              {...form.register("delivery.name")} />
            {errors?.name && <p id="checkout-delivery-name-error" className="text-xs text-destructive">{t("delivery.nameError")}</p>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="checkout-delivery-phone">{t("delivery.phone")}</Label>
            <Input id="checkout-delivery-phone" type="tel" autoComplete="shipping tel" maxLength={30}
              aria-invalid={Boolean(errors?.phone)} aria-describedby={errors?.phone ? "checkout-delivery-phone-error" : undefined}
              {...form.register("delivery.phone")} />
            {errors?.phone && <p id="checkout-delivery-phone-error" className="text-xs text-destructive">{t("delivery.phoneError")}</p>}
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="checkout-delivery-address">{t("delivery.address")}</Label>
            <Textarea id="checkout-delivery-address" autoComplete="shipping street-address" placeholder={t("delivery.addressPlaceholder")} rows={2} maxLength={250}
              aria-invalid={Boolean(errors?.address)} aria-describedby={errors?.address ? "checkout-delivery-address-error" : undefined}
              {...form.register("delivery.address")} />
            {errors?.address && <p id="checkout-delivery-address-error" className="text-xs text-destructive">{t("delivery.addressError")}</p>}
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="checkout-delivery-instructions">{t("delivery.instructions")}</Label>
            <Input id="checkout-delivery-instructions" maxLength={250} {...form.register("delivery.instructions")} />
          </div>
        </div>
      )}
    </fieldset>
  );
}
