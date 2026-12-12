import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Grid } from "lucide-react";
import { InputFile } from "./InputFile";
import {
  inventorySources,
  productStatus,
  trackingType,
} from "../../constants/form-status";
import { SelectOptions } from "./SelectOptions";
import { InventorySourceSelector } from "./InventorySourceSelector";
import { Controller, useWatch, type UseFormReturn } from "react-hook-form";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldLabel } from "@/components/ui/field";
import { ProductTypeInput } from "../../product.schema";
import { EMPTY_SELECT_OPTIONS, useProductSelectOptionsQuery } from "../../hooks/useProductOptions.js";

export function RightColumnInfoCard({
  form,
  isEditing = false,
}: {
  form: UseFormReturn<ProductTypeInput>;
  isEditing?: boolean;
}) {
  const productSelectOptions = useProductSelectOptionsQuery().data ?? EMPTY_SELECT_OPTIONS;
  const selectedTrackingType = useWatch({ control: form.control, name: "trackingType" });
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Grid className="text-primary" />
          More Information
        </CardTitle>
        <CardDescription> Additional product details</CardDescription>
      </CardHeader>
      <CardContent>
        {/* image */}
        {!isEditing && (
          <InputFile
            urlName="imageUrl"
            fileName="imageFile"
            form={form}
            label="Default Image"
          />
        )}
        {/* Tracking Type */}
        {!isEditing && (
          <SelectOptions
            options={trackingType}
            label="Tracking Type"
            form={form}
            name="trackingType"
          />
        )}
        {selectedTrackingType === "batch" && (
          <fieldset className="my-3 space-y-2">
            <legend className="mb-2 text-sm font-medium">Dates required when receiving</legend>
            {([
              ["batchManufactureDateRequired", "Manufacture date"],
              ["batchExpiryDateRequired", "Expiry date"],
            ] as const).map(([name, label]) => (
              <Controller
                key={name}
                control={form.control}
                name={name}
                render={({ field }) => (
                  <Field orientation="horizontal">
                    <Checkbox
                      id={field.name}
                      ref={field.ref}
                      checked={field.value ?? name === "batchExpiryDateRequired"}
                      onBlur={field.onBlur}
                      onCheckedChange={field.onChange}
                    />
                    <FieldLabel htmlFor={field.name}>{label}</FieldLabel>
                  </Field>
                )}
              />
            ))}
          </fieldset>
        )}
        {/* status */}
        <SelectOptions
          options={productStatus}
          label="Status"
          form={form}
          name="status"
        />
        {/* inventoryOptions */}
        {!isEditing && (
          <InventorySourceSelector
            form={form}
            inventoryOptions={inventorySources}
          />
        )}
        {/* Supplier */}
        {!isEditing && (
          <SelectOptions
            options={productSelectOptions.suppliers}
            label="Select a supplier"
            form={form}
            name="supplierId"
          />
        )}
        {/* Brand */}
        <SelectOptions
          options={productSelectOptions.brands}
          label="Brand"
          form={form}
          name="brandId"
        />
        {/* Categories */}
        <SelectOptions
          options={productSelectOptions.categories}
          label="Categories"
          form={form}
          name="categoryId"
        />
        {/* Tags */}
        {/* <InputField
              placeholder="Add tags separated by commas"
              label="Tags"
              type="text"
              name="tags"
              form={form}
            /> */}
      </CardContent>
    </Card>
  );
}
